import { createHash } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { lstatSync } from "node:fs";
import { assertSafeSessionId } from "./session-paths.js";
import type { BackgroundWorktreeDelivery } from "../tool-system/builtin/background-jobs.js";
import { mutateJsonFile, readBoundedJsonFile } from "../utils/file-mutex.js";
import { validShellDeliveryRef, type ShellAttempt } from "../runtime/background-shell-delivery.js";
import type { SessionManager } from "./session-manager.js";

interface Receipt extends ShellAttempt {
  sessionStartedAt: number;
  checksum: string;
  delivery: BackgroundWorktreeDelivery;
  status: "completed";
  exitCode: 0;
}

const MAX_BYTES = 1024 * 1024;
const LIMIT = 64;
const validPath = (value: unknown): value is string =>
  typeof value === "string" && isAbsolute(value) && !value.includes("\0");
// Bind all fields as one storage record, including the generation. This
// detects damaged sidecars, not adversarial writes by the local OS user.
function checksum(data: Omit<Receipt, "checksum">) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
function valid(item: Receipt, sessionId: string) {
  if (!item || typeof item !== "object") return false;
  const { checksum: stored, ...fields } = item;
  if (checksum(fields) !== stored) return false;
  const d = item.delivery;
  return (
    item?.sessionId === sessionId &&
    Number.isSafeInteger(item.sessionStartedAt) &&
    item.sessionStartedAt > 0 &&
    typeof item.shellId === "string" &&
    !!item.shellId &&
    validShellDeliveryRef(item, item.shellId) &&
    item.status === "completed" &&
    item.exitCode === 0 &&
    !!d &&
    validPath(d.root) &&
    validPath(d.repositoryRoot) &&
    d.root !== d.repositoryRoot &&
    typeof d.branch === "string" &&
    !!d.branch &&
    typeof d.baseRef === "string" &&
    !!d.baseRef &&
    typeof d.headRef === "string" &&
    !!d.headRef &&
    d.headRef !== d.baseRef &&
    typeof d.hasUncommittedChanges === "boolean"
  );
}
function file(sessionId: string, storageDir: string) {
  assertSafeSessionId(sessionId);
  const dir = join(storageDir, sessionId);
  if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, "state.json")).isFile())
    throw new Error("Shell Session unavailable");
  return join(dir, "shell-deliveries.json");
}
function parse(raw: string | undefined, sessionId: string): Receipt[] {
  if (raw === undefined) return [];
  const rows = JSON.parse(raw);
  if (
    !Array.isArray(rows) ||
    rows.length > LIMIT ||
    !rows.every((item) => valid(item, sessionId)) ||
    new Set(rows.map((row) => row.workRef)).size !== rows.length
  )
    throw new Error("Invalid Shell delivery history");
  return rows;
}

/** Separate from the consumable notification queue. Never retain commands, output or patches. */
export function saveShellDelivery(
  attempt: ShellAttempt,
  storageDir: string,
  sessionStartedAt: number,
  delivery: BackgroundWorktreeDelivery,
) {
  const data = {
    ...attempt,
    sessionStartedAt,
    delivery,
    status: "completed",
    exitCode: 0,
  } as const;
  const item: Receipt = { ...data, checksum: checksum(data) };
  if (!valid(item, attempt.sessionId)) throw new Error("Invalid Shell delivery");
  mutateJsonFile(file(attempt.sessionId, storageDir), {
    parse: (raw) => parse(raw, attempt.sessionId),
    serialize: (rows) => JSON.stringify(rows),
    mutation: (rows) => {
      if (rows.some((row) => row.workRef === item.workRef))
        throw new Error("Duplicate Shell receipt");
      return { value: [item, ...rows].slice(0, LIMIT) };
    },
    mode: 0o600,
    maxBytes: MAX_BYTES,
  });
  return { workRef: item.workRef, startedAt: item.startedAt };
}
/** Only public selectors may cross the background listing IPC. */
export function shellSummary({ shellId, workRef, startedAt }: Receipt) {
  return { shellId, workRef, startedAt };
}

export function shellHistory(sessionId: string, sessions: SessionManager): Receipt[] {
  try {
    const path = file(sessionId, sessions.getStorageDir());
    const rows = parse(readBoundedJsonFile(path, MAX_BYTES), sessionId);
    if (!rows.length) return [];
    const owner = sessions.readSessionState(sessionId);
    if (owner?.sessionId !== sessionId) return [];
    return rows.filter((row) => row.sessionStartedAt === owner.startedAt);
  } catch {
    return [];
  }
}
