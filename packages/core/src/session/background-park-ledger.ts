import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mutateJsonFile, readBoundedJsonFile } from "../utils/file-mutex.js";
import { capturePersistentFileIdentity, persistentFileIdentityKey } from "./persistent-file-identity.js";
import { assertSafeSessionId } from "./session-paths.js";
import {
  MAX_BACKGROUND_PARK_MS,
  MAX_READINESS_TARGETS,
  readBackgroundWaitRef,
  type BackgroundParkRequest,
} from "../runtime/background-wait.js";

const LEASE_MS = 30_000;
/** Consecutive waits a wake turn may chain before a user instruction is required. */
export const MAX_CHAINED_BACKGROUND_PARKS = 10;
const CONTROL_BYTES = 32 * 1024;

const recordSchema = z
  .object({
    version: z.literal(1),
    id: z.string().uuid(),
    incarnation: z.string().min(1).max(200),
    origin: z.string().min(1).max(512),
    cwd: z.string().min(1).max(8_192),
    workspaceKey: z.string().max(4_096).optional(),
    permissionMode: z.enum(["default", "dontAsk", "plan"]),
    refs: z.array(z.string().min(1).max(750)).min(1).max(16),
    readiness: z.record(z.string(), z.string().regex(/^tcp1\.[0-9a-f-]{36}$/)).optional(),
    match: z.enum(["all", "any"]),
    createdAt: z.number().int().nonnegative(),
    deadline: z.number().int().nonnegative(),
    revision: z.number().int().positive(),
    stage: z.enum(["prepared", "armed", "ready", "claimed", "dispatching", "consumed", "revoked"]),
    result: z.string().max(16_384).optional(),
    leaseUntil: z.number().int().nonnegative().optional(),
    /** Number of wake turns that re-parked since the last user-originated wait. */
    chain: z.number().int().nonnegative().optional(),
  })
  .refine(({ refs, readiness }) => {
    const targets = Object.keys(readiness ?? {});
    return (
      targets.length <= MAX_READINESS_TARGETS &&
      targets.every((ref) => refs.includes(ref) && readBackgroundWaitRef(ref)?.kind === "shell")
    );
  });

export type ParkRecord = z.infer<typeof recordSchema>;

function parse(raw: string | undefined): ParkRecord | undefined {
  if (raw === undefined) return;
  return recordSchema.parse(JSON.parse(raw));
}

/** One record per durable Session. Claims use the same filesystem CAS as mailbox writes. */
export class BackgroundParkLedger {
  private readonly directory: string;

  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
  ) {
    this.directory = join(root, ".background-waits");
  }

  sessions(): string[] {
    try {
      return readdirSync(this.directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.endsWith(".lock"))
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private file(sessionId: string): string {
    assertSafeSessionId(sessionId);
    return join(this.directory, sessionId, "wait.json");
  }

  private binding(sessionId: string, saved?: string) {
    const directory = join(this.root, sessionId);
    try {
      const stat = lstatSync(directory, { bigint: true });
      if (!stat.isDirectory()) return;
      const raw = readBoundedJsonFile(join(directory, "state.json"), 4 * 1024 * 1024);
      if (!raw) return;
      const state = JSON.parse(raw) as {
        sessionId?: unknown;
        startedAt?: unknown;
        archivedAt?: unknown;
      };
      if (
        state.sessionId !== sessionId ||
        !Number.isSafeInteger(state.startedAt) ||
        typeof state.archivedAt === "number"
      )
        return;
      const legacy = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${state.startedAt}`;
      // Earlier waits have no volume UUID. Only accept them with their
      // original binding. Never infer a remount from the file number alone.
      const local = { key: legacy, matches: saved === legacy };
      if (process.platform !== "darwin") return local;
      try {
        const identity = capturePersistentFileIdentity(directory, stat);
        const key = `volume:${persistentFileIdentityKey(identity)}:${state.startedAt}`;
        return { key, matches: saved === key || local.matches };
      } catch (error) {
        // Volumes without a provable UUID can still park locally. A temporary
        // lookup failure must never let a new wait overwrite a bound one.
        if (saved?.startsWith("volume:")) throw error;
        const after = lstatSync(directory, { bigint: true });
        if (!after.isDirectory() || stat.dev !== after.dev || stat.ino !== after.ino ||
            stat.birthtimeNs !== after.birthtimeNs) return;
        return local;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  read(sessionId: string): ParkRecord | undefined {
    const current = parse(readBoundedJsonFile(this.file(sessionId), CONTROL_BYTES));
    if (current && this.binding(sessionId, current.incarnation)?.matches) return current;
  }

  /**
   * A turn delivering a parked result may park again (`chained`), but only up
   * to a bounded chain so a model that re-parks on every wake cannot loop
   * without a user instruction or another real completion.
   */
  prepare(
    sessionId: string,
    input: BackgroundParkRequest,
    chained = false,
  ): ParkRecord | undefined {
    if (
      !Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs < 1 ||
      input.timeoutMs > MAX_BACKGROUND_PARK_MS
    )
      return;
    return this.mutate(sessionId, (old, incarnation) => {
      if (old && old.stage !== "revoked" && old.stage !== "consumed") return;
      const chain = chained ? (old?.stage === "consumed" ? (old.chain ?? 0) : 0) + 1 : 0;
      if (chain > MAX_CHAINED_BACKGROUND_PARKS) return;
      const { timeoutMs, ...request } = input;
      const createdAt = this.now();
      return recordSchema.parse({
        version: 1,
        id: randomUUID(),
        incarnation,
        ...request,
        createdAt,
        deadline: createdAt + timeoutMs,
        revision: 1,
        stage: "prepared",
        ...(chain > 0 && { chain }),
      });
    });
  }

  activate(sessionId: string, expected: ParkRecord): ParkRecord | undefined {
    return this.transition(sessionId, expected, (row) =>
      row.stage === "prepared" ? { ...row, stage: "armed" } : undefined,
    );
  }

  revoke(sessionId: string, origin?: string): boolean {
    if (!this.read(sessionId)) return false;
    return !!this.mutate(sessionId, (row) =>
      row &&
      (!origin || row.origin === origin) &&
      row.stage !== "consumed" &&
      row.stage !== "revoked"
        ? { ...row, stage: "revoked", revision: row.revision + 1 }
        : undefined,
    );
  }

  ready(sessionId: string, expected: ParkRecord, result: string): ParkRecord | undefined {
    return this.transition(sessionId, expected, (row) =>
      row.stage === "armed" ? { ...row, stage: "ready", result } : undefined,
    );
  }

  claim(sessionId: string, expected: ParkRecord, result = expected.result): ParkRecord | undefined {
    const now = this.now();
    return this.transition(sessionId, expected, (row) =>
      row.stage === "ready" || (row.stage === "claimed" && (row.leaseUntil ?? 0) <= now)
        ? { ...row, stage: "claimed", result, leaseUntil: now + LEASE_MS }
        : undefined,
    );
  }

  rearmReadiness(sessionId: string, expected: ParkRecord): ParkRecord | undefined {
    return this.transition(sessionId, expected, (row) =>
      row.readiness && (row.stage === "ready" || row.stage === "claimed")
        ? { ...row, stage: "armed", result: undefined, leaseUntil: undefined }
        : undefined,
    );
  }

  beginDispatch(sessionId: string, expected: ParkRecord): ParkRecord | undefined {
    return this.transition(sessionId, expected, (row) =>
      row.stage === "claimed" && (row.leaseUntil ?? 0) > this.now()
        ? { ...row, stage: "dispatching", leaseUntil: undefined }
        : undefined,
    );
  }

  finish(sessionId: string, expected: ParkRecord): ParkRecord | undefined {
    return this.transition(sessionId, expected, (row) =>
      row.stage === "dispatching" ? { ...row, stage: "consumed" } : undefined,
    );
  }

  /**
   * Return an unaccepted dispatch to `ready`. The provider never proved it saw
   * the result (or the dispatching process died), so it stays deliverable and
   * no longer reports the Session as waiting on it.
   */
  release(sessionId: string, expected: ParkRecord): ParkRecord | undefined {
    return this.transition(sessionId, expected, (row) =>
      row.stage === "dispatching" ? { ...row, stage: "ready", leaseUntil: undefined } : undefined,
    );
  }

  private transition(
    sessionId: string,
    expected: Pick<ParkRecord, "id" | "revision">,
    update: (row: ParkRecord) => ParkRecord | undefined,
  ): ParkRecord | undefined {
    return this.mutate(sessionId, (row) => {
      if (!row || row.id !== expected.id || row.revision !== expected.revision) return;
      const next = update(row);
      if (next) return { ...next, revision: row.revision + 1 };
    });
  }

  private mutate(
    sessionId: string,
    update: (row: ParkRecord | undefined, incarnation: string) => ParkRecord | undefined,
  ): ParkRecord | undefined {
    return mutateJsonFile(this.file(sessionId), {
      parse,
      mutation: (previous) => {
        const binding = this.binding(sessionId, previous?.incarnation);
        if (!binding) return {};
        const value = update(binding.matches ? previous : undefined, binding.key);
        // Upgrade a legacy record only after proving the old device binding
        // and succeeding at its normal compare-and-set transition.
        if (value) value.incarnation = binding.key;
        return value ? { value, result: value } : {};
      },
      serialize: (value) => JSON.stringify(recordSchema.parse(value)) + "\n",
      mode: 0o600,
      maxBytes: CONTROL_BYTES,
    });
  }
}
