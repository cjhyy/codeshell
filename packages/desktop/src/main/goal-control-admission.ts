import { randomUUID } from "node:crypto";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import type { ParsedRpc } from "./agent-bridge-fallback.js";
import type { DesktopWorkerDriver } from "./desktop-host/worker-wire.js";

type Entry = {
  requestId: string | number;
  method: string;
  sessionId: string;
  expiresAtMs: number;
  monotonicDeadline: number;
  generation?: number;
  accepted: boolean;
  assertCurrent(): void;
};

const admissions = new WeakMap<object, Map<string, Entry>>();

export function openGoalControlAdmission(
  bridge: object,
  request: Pick<Entry, "requestId" | "method" | "sessionId" | "assertCurrent">,
  timeoutMs: number,
) {
  const active = admissions.get(bridge) ?? new Map<string, Entry>();
  if (active.size >= 128) throw new Error("Too many pending Goal controls");
  const token = randomUUID();
  const expiresAtMs = Date.now() + timeoutMs;
  const entry = {
    ...request,
    expiresAtMs,
    monotonicDeadline: performance.now() + timeoutMs,
    accepted: false,
  };
  active.set(token, entry);
  admissions.set(bridge, active);
  return {
    ticket: { token, expiresAtMs },
    close() {
      active.delete(token);
      return entry.accepted;
    },
  };
}

function matchAdmission(bridge: object, input: Record<string, unknown>) {
  const entry =
    typeof input.token === "string" ? admissions.get(bridge)?.get(input.token) : undefined;
  return entry &&
    entry.requestId === input.requestId &&
    entry.method === input.method &&
    entry.sessionId === input.sessionId &&
    entry.expiresAtMs === input.expiresAtMs
    ? entry
    : undefined;
}

function matchFrame(bridge: object, frame: ParsedRpc) {
  const ticket = frame.params?.goalControlAdmission;
  if (frame.method !== "agent/admittedGoalControl" || !ticket || typeof ticket !== "object") return;
  return matchAdmission(bridge, {
    ...ticket,
    requestId: frame.id,
    method: frame.params?.goalControlMethod,
    sessionId: frame.params?.sessionId,
  });
}

export function bindGoalControlWorker(bridge: object, frame: ParsedRpc, generation: number): void {
  const entry = matchFrame(bridge, frame);
  if (entry && entry.generation === undefined) entry.generation = generation;
}

function accept(entry: Entry | undefined, generation: number): boolean {
  if (
    !entry ||
    entry.accepted ||
    entry.generation !== generation ||
    Date.now() >= entry.expiresAtMs ||
    performance.now() >= entry.monotonicDeadline
  )
    return false;
  try {
    entry.assertCurrent();
  } catch {
    return false;
  }
  entry.accepted = true;
  return true;
}

export function claimColdGoalControl(
  bridge: object,
  frame: ParsedRpc,
  generation: number,
): boolean {
  return accept(matchFrame(bridge, frame), generation);
}

export async function dispatchWorkbenchGoalControl(
  owner: object,
  core: DesktopWorkerDriver,
  frame: ParsedRpc & { method: string; id: string | number },
  sessionId: string,
  assertCurrent: () => void,
  fallback: (frame: ParsedRpc, claim: () => boolean) => string | null,
): Promise<string> {
  const timeoutMs = 20_000;
  const requestId = `workbench-goal-${randomUUID()}`;
  const admission = openGoalControlAdmission(
    owner,
    { requestId, method: frame.method, sessionId, assertCurrent },
    timeoutMs,
  );
  const params = {
    ...frame.params,
    goalControlMethod: frame.method,
    goalControlAdmission: admission.ticket,
  };
  const wire = { id: requestId, method: "agent/admittedGoalControl", params };
  const reply = (payload: object) => JSON.stringify({ ...payload, jsonrpc: "2.0", id: frame.id });
  try {
    if (!core.canSend()) {
      const generation = core.workerGeneration();
      bindGoalControlWorker(owner, wire, generation);
      const response = fallback(wire, () => claimColdGoalControl(owner, wire, generation));
      if (response) return reply(JSON.parse(response));
      return reply({
        error: { code: ErrorCodes.Overloaded, message: "Agent worker is unavailable" },
      });
    }
    const outcome = await core.request(wire.method, params, {
      id: requestId,
      timeoutMs,
      consume: true,
      failFast: true,
      settleOnExit: true,
      meta: { origin: "host", producer: "workbench-goal-control" },
    });
    if (outcome.status === "result") return reply({ result: outcome.result });
    if (outcome.status === "error") return reply({ error: outcome.error });
    const accepted = admission.close();
    return reply({
      error: {
        code: accepted ? ErrorCodes.Overloaded : ErrorCodes.Cancelled,
        message: accepted
          ? "Goal control was accepted. Refresh the Goal to confirm the result."
          : "Goal control ended before acceptance and was not executed.",
      },
    });
  } finally {
    admission.close();
  }
}

/** Consume the private reply before normal Worker output reaches any renderer. */
export function handleGoalControlClaim(
  bridge: object,
  message: { method?: unknown; id?: unknown; params?: unknown } | undefined,
  generation: number,
  send: (line: string) => unknown,
): boolean {
  if (message?.method !== "desktop/goalControlClaim") return false;
  if (typeof message.id !== "string" || !message.id.startsWith("goal-control-claim-")) return true;
  const input = message.params;
  const entry =
    input && typeof input === "object"
      ? matchAdmission(bridge, input as Record<string, unknown>)
      : undefined;
  send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: accept(entry, generation) }));
  return true;
}
