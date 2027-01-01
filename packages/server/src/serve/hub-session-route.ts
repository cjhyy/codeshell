import { sessionPayload, validateSessionV3HostResult } from "@cjhyy/code-shell-core/session-v2";
import {
  DirectoryError,
  isHostQuickChatId,
  nativeSessionCapabilities,
  SessionRuntime,
} from "@cjhyy/code-shell-host/session-v2";
import type { HubInputDispatcher, InputDispatch } from "./hub-input-dispatch.js";
import type { createHubSessionInput, HubSessionConnection } from "./hub-session-input.js";
import { hostQueryError } from "./worker-request-policy.js";

const runtime = new SessionRuntime();

/** Serialize a tab only through handoff. Charge the still-pending answer to
 * the same connection until the receipt can be delivered. */
export async function routeHubSessionInput(
  inputs: ReturnType<typeof createHubSessionInput>,
  connection: HubSessionConnection,
  dispatcher: HubInputDispatcher,
  request: {
    method: string;
    params?: Record<string, unknown>;
    id: string | number;
    username: string;
  },
  route: (params: Record<string, unknown>, input: InputDispatch) => Promise<void>,
  send: (line: string) => void,
  pending: (delta: number) => void,
  stop: (params: Record<string, unknown>) => Promise<void>,
) {
  const { method, params, id, username } = request;
  const reply = (answer: { result: unknown } | { error: unknown }) => {
    if (connection.version && method !== "initialize" && "result" in answer) {
      validateSessionV3HostResult(method, answer.result);
      answer = { result: sessionPayload(connection.version, answer.result) };
    }
    send(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
  };
  const fail = (error: unknown) =>
    send(
      error instanceof DirectoryError
        ? hostQueryError(id, error.code, error.message)
        : hostQueryError(id, -32000, "Hub session request could not be verified"),
    );
  try {
    if (inputs.quick.handles(method)) {
      reply({ result: await inputs.quick.control(method, params, username, connection) });
      return;
    }
    const action = inputs.handle(method, params, username, connection);
    if (!action) return;
    if ("cancel" in action && action.cancel) return stop(action.cancel);
    if (!("run" in action) || !action.run) return reply(action);
    const { run } = action;
    const { handedOff, receipt } = submitHubRun(
      inputs,
      connection,
      username,
      dispatcher,
      run,
      route,
    );
    pending(1);
    const answered = receipt
      .then((receipt) => reply({ result: { receipt } }))
      // The worker may have it: no code here may read as a refusal.
      .catch(() => fail(undefined))
      .finally(() => pending(-1));
    await Promise.race([handedOff, answered]);
  } catch (error) {
    fail(error);
  }
}

export function submitHubRun(
  inputs: ReturnType<typeof createHubSessionInput>,
  connection: HubSessionConnection,
  username: string,
  dispatcher: HubInputDispatcher,
  run: Parameters<HubInputDispatcher["submit"]>[0],
  route: (params: Record<string, unknown>, input: InputDispatch) => Promise<void>,
) {
  const { sessionId } = run.params;
  return dispatcher.submit(run, (input) => {
    const dispatch = () =>
      runtime.send(
        {
          capabilities: nativeSessionCapabilities(),
          send: (params: typeof run.params) => route(params, input),
        },
        run.params,
        { goal: "goal" in run.workerParams || "goalContinuation" in run.workerParams },
      );
    return typeof sessionId === "string" && isHostQuickChatId(sessionId)
      ? inputs.quick.dispatch(connection, username, sessionId, dispatch)
      : dispatch();
  });
}
