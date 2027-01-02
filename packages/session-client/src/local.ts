import type {
  LocalSessionPort,
  LocalSessionInput,
  LocalSessionResult,
  LocalSessionGoals,
  SessionControl,
} from "@cjhyy/code-shell-core/session-v2";
import { check } from "./protocol.js";

type LocalAcceptance = "accepted" | "rejected" | "unknown";

export type LocalSession = Omit<LocalSessionPort, "submit" | "control"> &
  LocalSessionGoals & {
    /** Await the terminal response for command rendering. */
    run(
      input: LocalSessionInput | string,
      sessionId?: string,
      onResponse?: () => void,
    ): Promise<LocalSessionResult>;
    cancel(sessionId: string, reason?: string, expectedRunId?: string): Promise<void>;
  };

/** Each instance owns one physical connection. No reconnect or replay of
 * unconfirmed input. A terminal reply is never used to infer acceptance. */
export function connectLocalSession(port: LocalSessionPort): LocalSession & {
  submitInput(
    input: LocalSessionInput,
    onResponse?: () => void,
  ): {
    acceptance: Promise<LocalAcceptance>;
    completion: Promise<LocalSessionResult>;
  };
} {
  const { submit, control, close, ...services } = port;
  let closed = false;
  async function apply(sessionId: string, command: SessionControl, reason?: string) {
    check(!closed, "Session closed");
    const result = await control(sessionId, command, reason);
    check(result.kind === "completed", "Session control " + result.kind);
    return result.value;
  }
  async function goal(sessionId: string, command: SessionControl) {
    const value = await apply(sessionId, command);
    if (value === null) return null;
    check(
      typeof value === "object" && !Array.isArray(value) && typeof value.objective === "string",
      "Invalid goal response",
    );
    const { objective, goalId, revision, paused } = value;
    check(
      (goalId === undefined || typeof goalId === "string") &&
        (revision === undefined ||
          (typeof revision === "number" && Number.isSafeInteger(revision))) &&
        (paused === undefined || typeof paused === "boolean"),
      "Invalid goal version",
    );
    return {
      objective,
      ...(goalId !== undefined && { goalId }),
      ...(revision !== undefined && { revision }),
      ...(paused !== undefined && { paused }),
    };
  }
  function submitInput(input: LocalSessionInput, onResponse?: () => void) {
    check(!closed, "Session closed");
    let report!: (status: LocalAcceptance) => void;
    const acceptance = new Promise<LocalAcceptance>((resolve) => {
      report = resolve;
    });
    const completion = submit(input, () => report("accepted"), onResponse);
    void completion.then(
      () => report("unknown"),
      (error: unknown) =>
        report(
          error instanceof Error && "code" in error && error.code === "SESSION_COMMAND_STOPPED"
            ? "rejected"
            : "unknown",
        ),
    );
    return { acceptance, completion };
  }
  return {
    ...services,
    submitInput,
    async run(input, sessionId, onResponse) {
      const params =
        typeof input === "string" ? { task: input, sessionId: sessionId ?? "" } : input;
      return submitInput(params, onResponse).completion;
    },
    async cancel(sessionId, reason, expectedRunId) {
      await apply(sessionId, {
        kind: "stop", ...(expectedRunId !== undefined && { expectedRunId }),
      }, reason);
    },
    goalGetState: (id) => goal(id, { kind: "goalGet" }),
    goalUpdate: (id, patch) => goal(id, { ...patch, kind: "goalUpdate" }),
    goalClear: async (id) => (await apply(id ?? "", { kind: "goalClear" })) === true,
    goalDelete: async (id, expected) =>
      (await apply(id, {
        kind: "goalDelete",
        expectedGoalId: expected.goalId,
        expectedRevision: expected.revision,
      })) === true,
    close() {
      if (closed) return;
      closed = true;
      close();
    },
  };
}
