import { createHash, randomUUID } from "node:crypto";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import type { ParsedRpc } from "./agent-bridge-fallback.js";
import type { DesktopWorkerDriver } from "./desktop-host/worker-wire.js";

type Entry = {
  requestId: string | number;
  method: string;
  sessionId: string;
  expiresAtMs: number;
  monotonicDeadline: number;
  token: string;
  generation?: number;
  intent?: string;
  resume?: boolean;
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
    token,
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

function intentOf(frame: ParsedRpc) {
  const {
    goalControlMethod: _method,
    goalControlAdmission: _ticket,
    ...params
  } = frame.params ?? {};
  // Hash the JSON on the wire, including the CAS base. Never echo the objective in a claim.
  return createHash("sha256").update(JSON.stringify(params)).digest("hex");
}

export function bindGoalControlWorker(bridge: object, frame: ParsedRpc, generation: number): void {
  const entry = matchFrame(bridge, frame);
  if (!entry || entry.generation !== undefined) return;
  entry.generation = generation;
  entry.intent = intentOf(frame);
  entry.resume = entry.method === "agent/goalUpdate" && frame.params?.paused === false;
  Object.assign(frame.params!.goalControlAdmission as object, { intent: entry.intent });
}

/** Exit can precede a generation change, including inside assertCurrent().
 * Keep accepted tickets intact so loss of the reply still means unknown. */
export function revokeWorkerGoalControls(bridge: object): void {
  const active = admissions.get(bridge);
  if (!active) return;
  for (const [token, entry] of active) {
    if (!entry.accepted && entry.generation !== undefined) active.delete(token);
  }
}

/** An unscoped Stop also fences a resume still buffered ahead of Worker admission. */
export function revokePendingGoalResume(bridge: object, frame: ParsedRpc): void {
  const params = frame.params;
  if (
    frame.method !== "agent/cancel" ||
    !params?.sessionId ||
    "expectedClientMessageId" in params ||
    "expectedRunId" in params
  )
    return;
  const active = admissions.get(bridge);
  if (!active) return;
  for (const [token, entry] of active) {
    if (!entry.accepted && entry.resume && entry.sessionId === params.sessionId)
      active.delete(token);
  }
}

type Generation = number | (() => number);

function accept(
  bridge: object,
  entry: Entry | undefined,
  generation: Generation,
  intent: unknown,
): boolean {
  if (!entry || !entry.intent || entry.intent !== intent) return false;
  const current = () =>
    admissions.get(bridge)?.get(entry.token) === entry &&
    !entry.accepted &&
    entry.generation === (typeof generation === "number" ? generation : generation()) &&
    Date.now() < entry.expiresAtMs &&
    performance.now() < entry.monotonicDeadline;
  if (!current()) return false;
  try {
    entry.assertCurrent();
  } catch {
    return false;
  }
  // Authority checks can perform synchronous disk I/O or revoke this very ticket.
  if (!current()) return false;
  entry.accepted = true;
  return true;
}

export function claimColdGoalControl(
  bridge: object,
  frame: ParsedRpc,
  generation: Generation,
): boolean {
  return accept(bridge, matchFrame(bridge, frame), generation, intentOf(frame));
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
      const response = fallback(wire, () =>
        claimColdGoalControl(owner, wire, () => core.workerGeneration()),
      );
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
  generation: Generation,
  send: (line: string) => unknown,
): boolean {
  if (message?.method !== "desktop/goalControlClaim") return false;
  if (typeof message.id !== "string" || !message.id.startsWith("goal-control-claim-")) return true;
  const input = message.params;
  const entry =
    input && typeof input === "object"
      ? matchAdmission(bridge, input as Record<string, unknown>)
      : undefined;
  send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: accept(bridge, entry, generation, (input as { intent?: unknown } | null)?.intent),
    }),
  );
  return true;
}
