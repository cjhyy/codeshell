/** Which window each driver snapshot was read from, so a call that names only an
 * `element_token` is authorized for, and sent to, that same application. */
import { batchSteps } from "./input-gate-policy.js";

type JsonRecord = Record<string, unknown>;
interface SnapshotWindow {
  pid: number;
  windowId?: number;
}

const TOKEN = /^(s[0-9a-f]{8}):[0-9]+$/;
const SNAPSHOT = /^s[0-9a-f]{8}$/;
/** Bounded by count, not by time: the driver itself refuses a stale token. */
const MAX_SNAPSHOTS = 512;

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
const id = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export class SnapshotTargets {
  private readonly windows = new Map<string, SnapshotWindow>();

  /** Learn from a window read, or from the read at the end of a batch. */
  observe(response: unknown): void {
    const value = record(record(record(response)?.result)?.structuredContent);
    if (!value) return;
    for (const state of [value, record(record(value.observation)?.state)]) {
      const pid = id(state?.pid);
      const snapshot = state?.snapshot_id;
      if (!pid || typeof snapshot !== "string" || !SNAPSHOT.test(snapshot)) continue;
      this.windows.delete(snapshot);
      this.windows.set(snapshot, { pid, windowId: id(state?.window_id) });
      if (this.windows.size > MAX_SNAPSHOTS) this.windows.delete(this.windows.keys().next().value!);
    }
  }

  /** The request with its target spelled out. Undefined when nothing was added:
   * a pid the model named is never rewritten, and the driver refuses a token
   * that does not belong to it. */
  bind(request: unknown): JsonRecord | undefined {
    const message = record(request);
    const params = record(message?.params);
    const args = record(params?.arguments);
    if (!message || message.method !== "tools/call" || !params || !args) return;
    if (args.target !== undefined || args.scope === "desktop") return;
    const window =
      params.name === "run_steps" ? this.batchWindow(args) : this.window(args.element_token);
    if (!window) return;
    const named = args.window_id === undefined && window.windowId !== undefined;
    // A PID can own several Chrome windows. A PID-only token call still
    // needs the window of the snapshot, including before the grant check.
    if (args.pid !== undefined && (args.pid !== window.pid || !named)) return;
    return {
      ...message,
      params: {
        ...params,
        arguments: {
          ...args,
          pid: window.pid,
          ...(named ? { window_id: window.windowId } : {}),
        },
      },
    };
  }

  private window(token: unknown): SnapshotWindow | undefined {
    const snapshot = typeof token === "string" ? TOKEN.exec(token)?.[1] : undefined;
    return snapshot ? this.windows.get(snapshot) : undefined;
  }

  /** The one window every token of the batch was read from. */
  private batchWindow(args: JsonRecord): SnapshotWindow | undefined {
    let found: SnapshotWindow | undefined;
    for (const step of batchSteps(args) ?? []) {
      if (step.args.element_token === undefined) continue;
      const window = this.window(step.args.element_token);
      if (!window || (found && found.pid !== window.pid)) return;
      found = found && found.windowId !== window.windowId ? { pid: window.pid } : (found ?? window);
    }
    return found;
  }
}
