import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import {
  RUNTIME_VERSION,
  type AcpHostInvocation,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";

export const VERSION_TIMEOUT_MS = 5_000;
const VERSION_TTL_MS = 30_000;
const exec = promisify(execFile);

// null denotes a completed probe with no recognizable version.
type VersionProbe = () => Promise<string | null | undefined>;
type WorkspaceObservation = { expires: number; version: string | null };
type WorkspaceOrder = { completed: number; blocked?: { ordinal: number; version: string | null } };
type WorkspaceAdmission = {
  ordinal: number;
  expires: number;
  orderIsCurrent(): boolean;
  version: Promise<string | undefined>;
  blockingVersion(): string | null | undefined;
};

export function probeRuntimeVersion({ command, cwd, environment, signal }: AcpHostInvocation) {
  return exec(command, ["--version"], {
    cwd,
    env: environment,
    timeout: VERSION_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
    windowsHide: true,
    signal,
  }).then(
    ({ stdout }) =>
      stdout
        .trim()
        .split(/\s+/)
        .find((part) => RUNTIME_VERSION.test(part)) ?? null,
    () => undefined,
  );
}

export function runtimeWorkspaceIdentity(path: string) {
  if (!isAbsolute(path)) throw new Error("Runtime working directory must be absolute");
  const cwd = realpathSync(path);
  const info = lstatSync(cwd, { bigint: true });
  if (!info.isDirectory()) throw new Error("Runtime working directory is not a directory");
  return { cwd, dev: String(info.dev), ino: String(info.ino) };
}

export type RuntimeWorkspaceIdentity = ReturnType<typeof runtimeWorkspaceIdentity>;

export function runtimeAdmissionVersionKey(
  versionKey: string,
  command: string,
  workspace: RuntimeWorkspaceIdentity,
  environment: NodeJS.ProcessEnv,
): string {
  return createHash("sha256")
    .update(JSON.stringify([versionKey, command, workspace, Object.entries(environment).sort()]))
    .digest("hex");
}

export class ExternalRuntimeVersions {
  private readonly admissions = new Map<string, WorkspaceAdmission>();
  private readonly workspaceObservations = new Map<string, WorkspaceObservation>();
  private readonly settings = new Map<string, { version: string | null; lastKnown?: string }>();
  private readonly workspaceOrders = new Map<string, WorkspaceOrder>();
  private nextOrdinal = 0;
  private readonly pendingSettings = new Map<string, symbol>();

  constructor(
    private readonly capacity: number,
    private readonly onWorkspaceVersionChanged?: () => void,
  ) {}

  settingsObservation(key: string) {
    return this.settings.get(key);
  }

  workspaceObservation(key: string) {
    return this.workspaceObservations.get(key);
  }

  /** A private Settings invocation may report a version, with no authority to admit a workspace. */
  async check(key: string, probe: VersionProbe): Promise<string | null | undefined> {
    const pending = Symbol();
    this.remember(this.pendingSettings, key, pending);
    try {
      const version = await probe();
      if (this.pendingSettings.get(key) === pending && version !== undefined) {
        const lastKnown = version ?? this.settings.get(key)?.lastKnown;
        this.remember(this.settings, key, { version, lastKnown });
      }
      return version;
    } finally {
      if (this.pendingSettings.get(key) === pending) this.pendingSettings.delete(key);
    }
  }

  private beginWorkspaceProbe(key: string, belowMinimum: (version: string) => boolean) {
    const order = this.workspaceOrders.get(key) ?? { completed: 0 };
    this.remember(this.workspaceOrders, key, order);
    const ordinal = ++this.nextOrdinal;
    const orderIsCurrent = () => this.workspaceOrders.get(key) === order;
    return {
      ordinal,
      orderIsCurrent,
      blockingVersion: () => {
        // An evicted ordering record can no longer establish a safe launch order.
        if (!orderIsCurrent()) return null;
        return order.blocked && order.blocked.ordinal > ordinal ? order.blocked.version : undefined;
      },
      publish: (version: string | null, expires: number, invalidateAdmission = false) => {
        if (!orderIsCurrent() || ordinal <= order.completed) return false;
        order.completed = ordinal;
        const admission = this.admissions.get(key);
        if (invalidateAdmission && admission && admission.ordinal < ordinal) this.admissions.delete(key);

        const last = this.workspaceObservations.get(key)?.version;
        if (version === null && typeof last === "string" && belowMinimum(last)) {
          // An unrecognized version is a completed check, but does not erase a known refusal.
          order.blocked = { ordinal, version: last };
        } else {
          if (version === null || belowMinimum(version)) order.blocked = { ordinal, version };
          this.remember(this.workspaceObservations, key, { expires, version });
          this.onWorkspaceVersionChanged?.();
        }
        return true;
      },
    };
  }

  /** A project check updates presentation. It never supplies a launch measurement. */
  async checkWorkspace(key: string, probe: VersionProbe, belowMinimum: (version: string) => boolean) {
    const attempt = this.beginWorkspaceProbe(key, belowMinimum);
    const version = await probe();
    if (version !== undefined && !attempt.publish(version, Date.now() + VERSION_TTL_MS, true))
      throw new Error("Workspace version check was superseded");
    return version;
  }

  admit(key: string, probe: VersionProbe, belowMinimum: (version: string) => boolean) {
    return this.prepareAdmission(key, probe, belowMinimum).version;
  }

  /** Share one actual launch probe, and retain its fence until the caller starts the process. */
  prepareAdmission(key: string, probe: VersionProbe, belowMinimum: (version: string) => boolean): WorkspaceAdmission {
    const now = Date.now();
    const previous = this.admissions.get(key);
    if (previous && previous.expires > now && previous.orderIsCurrent()) return previous;
    const attempt = this.beginWorkspaceProbe(key, belowMinimum);
    const forget = () => {
      if (this.admissions.get(key) === entry) this.admissions.delete(key);
    };
    const expires = now + VERSION_TTL_MS;
    const entry: WorkspaceAdmission = {
      ordinal: attempt.ordinal,
      orderIsCurrent: attempt.orderIsCurrent,
      blockingVersion: attempt.blockingVersion,
      expires,
      version: probe().then(
        (version) => {
          if (!version) forget();
          if (version !== undefined) attempt.publish(version, expires);
          return version ?? undefined;
        },
        (error) => {
          forget();
          throw error;
        },
      ),
    };
    this.remember(this.admissions, key, entry);
    return entry;
  }

  private remember<T>(cache: Map<string, T>, key: string, entry: T): void {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > this.capacity) cache.delete(cache.keys().next().value!);
  }
}
