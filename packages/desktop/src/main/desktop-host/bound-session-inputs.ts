import { SessionManager, type PermissionMode } from "@cjhyy/code-shell-core";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { createHash } from "node:crypto";
import {
  isPermissionMode,
  sessionGoalAction,
  sessionAccessRevoked,
  sessionV3,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { BoundSessionInput } from "@cjhyy/code-shell-pet/host";
import type {
  NativeInputDispatch,
  SessionReadAuthority,
  sessionV2Methods,
} from "./session-v2-methods.js";

const method = "session-v2/sessions/queue";
type Action = SessionV3Params<typeof method>["action"];
type Snapshot = SessionV3Result<typeof method>;
type Item = Snapshot["items"][number];

/** Who inside the product sent a message. Main names it; no client can. */
export type HostInputSource = "notice" | "panel" | "automation";
export interface HostSessionInput extends BoundSessionInput {
  source: HostInputSource;
  displayText?: string;
  attachments?: unknown[];
  /** These only ever narrow what the Session itself allows. */
  permissionCeiling?: PermissionMode;
  planMode?: true;
  /** A scheduled task pins its model: the Session must still use it. */
  modelPin?: string;
  modelTraceSource?: string;
}
export type HostInputOutcome =
  /** Its turn ended, for whatever reason the runtime gives. */
  | { status: "ended"; text?: string; reason?: string }
  /** Refused, or failed after it started. */
  | { status: "failed"; message: string; code?: number }
  /** Not sent, and it will not be. */
  | { status: "skipped"; message: string }
  | { status: "withdrawn" }
  | { status: "unconfirmed" }
  /** No such Session in the directory, or nobody may open it. `kept`: it was there when
   * the message was queued, so this is not a Session still waiting to be created. */
  | { status: "unavailable"; kept?: true };

const explanations = {
  paused: "已排队，队列已暂停。请在桌面恢复队列，无需重复发送。",
  prior: "已排队，队首消息的送达情况待确认。请在桌面核对。",
  other: "已排队，队首消息需由其他设备处理。请在原设备继续或移除队首消息。",
  question: "已排队，目标正在等待回答。请先在桌面回答当前问题，队列随后会继续。",
  rejected: "会话拒绝了这条消息，请查看会话状态后重试。",
  unconfirmed: "消息送达情况暂不明确，请先在会话中核对，勿重复发送。",
};
type Reason = keyof typeof explanations;
const BUSY_TASK = "这个会话已有一条后台消息在等待，本次没有发送。";
const PAUSED_TASK = "会话的消息队列已暂停，本次没有发送。恢复队列后，下次会照常执行。";

/** Unattended input does not wait out a person's Stop, and does not pile up. */
const unattended = (source: unknown) => source === "automation" || source === "panel";

export interface BoundInputNotice {
  sessionId: string;
  clientMessageId: string;
  turnId: string;
  text: string;
}

export function openAnswer(id: string) {
  const goal = new SessionManager().readSessionState(id)?.goalLifecycle;
  // A question is visible before the original run finishes parking.
  if (!goal || goal.phase === "terminal" || goal.phase === "paused" || goal.question?.answer)
    return;
  const questionKey = goalReplyKey(goal, goal.question?.text);
  if (questionKey)
    return {
      kind: "answerGoal" as const,
      goalId: goal.goalId,
      revision: goal.revision,
      questionKey,
    };
}

function inputIdOf(clientMessageId: string) {
  const key = sessionV3["session-v2/sessions/getInputReceipt"].params.shape.inputId;
  return key.safeParse(clientMessageId).success
    ? clientMessageId
    : "im-" + createHash("sha256").update(clientMessageId).digest("hex");
}

/** What the queue keeps with the message, so a restart applies the same limits. */
function stored(input: HostSessionInput) {
  const { source, displayText, attachments, permissionCeiling, planMode, modelPin } = input;
  const { modelTraceSource } = input;
  return JSON.parse(
    JSON.stringify({
      source,
      displayText,
      attachments,
      permissionCeiling,
      planMode,
      modelPin,
      modelTraceSource,
    }),
  ) as Record<string, string>;
}

export type HostRunFields = Pick<
  HostSessionInput,
  "permissionCeiling" | "planMode" | "modelTraceSource" | "modelPin"
> & {
  trigger?: "host_message";
  allowBackgroundShells?: false;
  /** Runs with the Session's own permission, as the person set it there. */
  ownPermission?: true;
};
/** The run fields a kept message adds to what its Session allows. */
function hostFields(payload: Item["payload"]): HostRunFields | undefined {
  if (!payload?.source) return;
  const { permissionCeiling, planMode, modelTraceSource, modelPin } = payload;
  return {
    ...(isPermissionMode(permissionCeiling) && { permissionCeiling }),
    ...(planMode === true && { planMode }),
    ...(typeof modelTraceSource === "string" && { modelTraceSource }),
    ...(typeof modelPin === "string" && { modelPin }),
    ...(unattended(payload.source) && { ownPermission: true as const }),
    // A scheduled turn must not lift an earlier Stop's hold on automatic
    // wake-ups, and its task is over when the turn is.
    ...(payload.source === "automation" && {
      trigger: "host_message" as const,
      allowBackgroundShells: false as const,
    }),
  };
}

async function ended(sent: Promise<unknown>): Promise<HostInputOutcome> {
  try {
    const { text, reason } = ((await sent) ?? {}) as { text?: unknown; reason?: unknown };
    return {
      status: "ended",
      ...(typeof text === "string" && { text }),
      ...(typeof reason === "string" && { reason }),
    };
  } catch (error) {
    const { message, code } = (error ?? {}) as { message?: unknown; code?: unknown };
    return {
      status: "failed",
      message: typeof message === "string" ? message : String(error),
      ...(typeof code === "number" && { code }),
    };
  }
}

/** A private submitter of the same directory queue used by the workbench.
 * Only the original principal can claim its items. Nothing is replayed from
 * memory, and an unconfirmed submission is left for receipt reconciliation. */
export function boundSessionInputs(deps: {
  sessions: Pick<
    ReturnType<typeof sessionV2Methods>,
    "pendingQueues" | "boundQueue" | "submitBoundInput" | "recordBoundNotice"
  >;
  authority: SessionReadAuthority;
  hostId(): Promise<string>;
  notify?(event: BoundInputNotice): void | Promise<void>;
  ready(): boolean;
  startWorker(): void;
  idle(id: string): Promise<boolean>;
  dispatch(
    ...args: [...Parameters<NativeInputDispatch>, owner: boolean, limits?: HostRunFields]
  ): Promise<unknown>;
}) {
  const { sessions, authority } = deps;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const active = new Map<string, Promise<void>>();
  const publishing = new Set<string>();
  /** Callers waiting for the end of their own input's turn. */
  const waiting = new Map<string, Map<string, (outcome: HostInputOutcome) => void>>();
  /** Inputs whose turn is running; their own dispatch reports the end. */
  const running = new Set<string>();
  let closed = false;
  let retryStartup: ReturnType<typeof setTimeout> | undefined;

  async function queue(sessionId: string, action: Action) {
    const params = { hostId: await deps.hostId(), sessionId, action };
    const result = await sessions.boundQueue(authority, params, deps.idle);
    return sessionV3[method].result.parse(result);
  }

  function wake(id: string, delay = 0) {
    if (closed || timers.has(id)) return;
    const timer = setTimeout(() => {
      timers.delete(id);
      void drain(id);
    }, delay);
    timer.unref();
    timers.set(id, timer);
  }

  function blocked(snapshot: Snapshot): Reason | undefined {
    if (snapshot.paused) return "paused";
    const first = snapshot.items[0];
    if (first?.status === "unconfirmed") return "prior";
    if (!first?.mine) return "other";
    if (!first.payload?.answer && openAnswer(snapshot.sessionId)) return "question";
  }

  function settle(sessionId: string, inputId: string, outcome: HostInputOutcome) {
    const session = waiting.get(sessionId);
    session?.get(inputId)?.(outcome);
    session?.delete(inputId);
    if (!session?.size) waiting.delete(sessionId);
  }

  /** Someone removed it, or nobody can tell what became of it. */
  function settleAbsent({ sessionId, items }: Snapshot) {
    for (const inputId of waiting.get(sessionId)?.keys() ?? []) {
      if (running.has(inputId)) continue;
      const item = items.find((entry) => entry.mine && entry.inputId === inputId);
      if (!item) settle(sessionId, inputId, { status: "withdrawn" });
      else if (item.status === "unconfirmed") settle(sessionId, inputId, { status: "unconfirmed" });
      else if (item.status === "rejected")
        settle(sessionId, inputId, { status: "failed", message: explanations.rejected });
    }
  }

  // Delivery may wait for the native gateway to reconnect. Never hold a
  // Session claim or the startup scan while the outbox is unavailable.
  function report(snapshot: Snapshot, item: Item, reason: Reason) {
    if (!deps.notify || item.payload?.source || item.payload?.lastNotice === reason) return;
    const { sessionId, generation } = snapshot;
    const clientMessageId = String(item.payload?.clientMessageId ?? item.inputId);
    const turnId = `queue:${generation}:${reason}:${item.inputId}`;
    if (publishing.has(turnId)) return;
    publishing.add(turnId);
    const text =
      reason === "rejected" && item.payload?.answer
        ? "原目标问题已失效或回答被拒绝，这条回答未发送。请查看当前会话。"
        : explanations[reason];
    void Promise.resolve()
      .then(() => deps.notify!({ sessionId, clientMessageId, turnId, text }))
      .then(() => sessions.recordBoundNotice(authority, snapshot, item, reason))
      .catch(() => wake(sessionId, 2000))
      .finally(() => publishing.delete(turnId));
  }

  function outcomes(snapshot: Snapshot) {
    for (const item of snapshot.items) {
      // Older rejected items predate status tracking and may already have been reported.
      if (!item.mine || typeof item.payload?.lastNotice !== "string") continue;
      if (item.status === "rejected" || (item.status === "unconfirmed" && item.removable))
        report(snapshot, item, item.status);
    }
  }

  async function sendNext(sessionId: string) {
    let snapshot = await queue(sessionId, { kind: "read" });
    settleAbsent(snapshot);
    if (snapshot.paused)
      for (const item of snapshot.items) {
        if (!item.mine || item.status !== "queued" || !unattended(item.payload?.source)) continue;
        const { generation, version: expected } = snapshot;
        snapshot = await queue(sessionId, { kind: "cancel", id: item.id, generation, expected });
        settle(sessionId, item.inputId, { status: "skipped", message: PAUSED_TASK });
      }
    const { generation, version: expected, items } = snapshot;
    if (closed) return;
    outcomes(snapshot);
    const pending = items.filter((item) => item.mine && item.status === "queued");
    if (!pending.length) return;
    const first = items[0]!;
    const reason = blocked(snapshot);
    if (reason) {
      for (const item of pending) report(snapshot, item, reason);
      return wake(sessionId, 2000);
    }
    // Main owns lazy startup. Its worker-started event will resume this queue.
    if (!deps.ready()) return deps.startWorker();
    const { id, inputId, text, payload } = first;
    const { token } = await queue(sessionId, {
      kind: "claim",
      generation,
      expected,
      id,
      mode: "send",
    });
    if (!token) return;
    let outcome: Extract<Action, { kind: "resolve" }>["outcome"] = "unconfirmed";
    let turn: Promise<HostInputOutcome> | undefined;
    try {
      if (closed || !deps.ready()) {
        outcome = "queued";
        return;
      }
      const answer = payload?.answer ? sessionGoalAction.parse(payload.answer) : undefined;
      if (
        answer &&
        (answer.kind !== "answerGoal" || openAnswer(sessionId)?.questionKey !== answer.questionKey)
      ) {
        outcome = "rejected";
        return;
      }
      const { receipt } = await sessions.submitBoundInput(
        authority,
        sessionId,
        inputId,
        text,
        (params, ctx) => {
          const sent = deps.dispatch(params, ctx, payload?.fromOwner === true, hostFields(payload));
          turn = ended(sent);
          return sent;
        },
        answer,
        {
          ...(typeof payload?.displayText === "string" && { displayText: payload.displayText }),
          ...(Array.isArray(payload?.attachments) && { attachments: payload.attachments }),
        },
      );
      if (receipt.status === "accepted") outcome = "delivered";
      else if (receipt.status === "rejected") outcome = "rejected";
      if (turn && outcome === "delivered" && waiting.get(sessionId)?.has(inputId)) {
        running.add(inputId);
        void turn.then((result) => {
          running.delete(inputId);
          settle(sessionId, inputId, result);
        });
      }
    } catch {
      // Leave the result unconfirmed. A late receipt can still resolve it.
    } finally {
      let after = await queue(sessionId, { kind: "resolve", generation, id, token, outcome });
      // The task or panel that sent it tells of the refusal. Nobody has to clear it here.
      if (outcome === "rejected" && unattended(payload?.source)) {
        const result = await turn;
        settle(
          sessionId,
          inputId,
          result?.status === "failed"
            ? result
            : {
                status: "failed",
                message: (result?.status === "ended" && result.text) || explanations.rejected,
              },
        );
        after = await queue(sessionId, {
          kind: "cancel",
          id,
          generation,
          expected: after.version,
        }).catch(() => after);
      }
      settleAbsent(after);
      outcomes(after);
      wake(sessionId);
    }
  }

  function drain(id: string) {
    if (closed) return;
    const current = active.get(id);
    if (current) {
      wake(id, 2000);
      return current;
    }
    // The directory refuses a claim while a turn, question or approval is active.
    const sending = sendNext(id)
      .catch((error) => {
        if (error?.code !== sessionAccessRevoked) {
          if (deps.ready()) wake(id, 2000);
          return;
        }
        for (const inputId of waiting.get(id)?.keys() ?? [])
          if (!running.has(inputId)) settle(id, inputId, { status: "unavailable", kept: true });
      })
      .finally(() => active.delete(id));
    active.set(id, sending);
    return sending;
  }

  async function resume() {
    if (closed) return;
    clearTimeout(retryStartup);
    try {
      const pending = await sessions.pendingQueues(authority);
      // A caller may still wait for an input that somebody removed meanwhile.
      for (const id of new Set([...pending, ...waiting.keys()])) await drain(id);
    } catch {
      if (!closed) retryStartup = setTimeout(resume, 2000).unref();
    }
  }

  return {
    /** `enqueue` for a caller in another process, where an error loses its details. */
    async keep(input: HostSessionInput): Promise<{ waits?: string; refused?: string }> {
      try {
        const waits = await this.enqueue(input);
        return waits ? { waits } : {};
      } catch (error) {
        const { code, message, uncertain } = error as Error & { code?: number; uncertain?: false };
        if (uncertain !== false && code !== sessionAccessRevoked) throw error;
        return { refused: message };
      }
    },
    /** Keep one message for a Session. Says why it has to wait, if something holds the queue. */
    async enqueue(input: BoundSessionInput | HostSessionInput) {
      const { sessionId, clientMessageId, text, fromOwner } = input;
      const inputId = inputIdOf(clientMessageId);
      let snapshot = await queue(sessionId, { kind: "read" });
      const { items, generation } = snapshot;
      const prior = items.find((item) => item.inputId === inputId);
      if (prior) {
        if (!prior.mine || prior.text !== text || prior.status !== "queued")
          throw Object.assign(Error("消息已登记，请查看会话中的送达状态。"), { uncertain: false });
      } else {
        // Only a person answers a Goal's question.
        const answer =
          "source" in input && unattended(input.source) ? undefined : openAnswer(sessionId);
        if (answer && items.some((item) => item.status !== "rejected")) {
          const refused =
            "当前目标正在等你回答，队首还有消息。这条回答未入队，请在桌面处理队列后再回答。";
          if ("source" in input) throw Object.assign(Error(refused), { uncertain: false });
          return refused;
        }
        snapshot = await queue(sessionId, {
          kind: "enqueue",
          ...(answer && { priority: "goal" as const, expected: snapshot.version }),
          generation,
          item: {
            id: inputId,
            inputId,
            text,
            payload: {
              fromOwner: fromOwner === true,
              clientMessageId,
              lastNotice: "",
              ...(answer && { answer }),
              ...("source" in input && stored(input)),
            },
          },
        });
      }
      const reason = blocked(snapshot);
      const item = snapshot.items.find((item) => item.mine && item.inputId === inputId);
      if (reason && item && item.payload?.lastNotice !== reason) {
        await sessions.recordBoundNotice(authority, snapshot, item, reason).catch(() => {});
      }
      wake(sessionId);
      return reason && explanations[reason];
    },
    /** Send one message and wait for its turn to end. It can wait in the queue first. */
    async run(input: HostSessionInput): Promise<HostInputOutcome> {
      const { sessionId, source } = input;
      const inputId = inputIdOf(input.clientMessageId);
      if (waiting.get(sessionId)?.has(inputId)) throw Error("这条消息正在处理。");
      const outcome = new Promise<HostInputOutcome>((resolve) => {
        const session = waiting.get(sessionId) ?? new Map();
        waiting.set(sessionId, session.set(inputId, resolve));
      });
      running.add(inputId); // Not in the queue yet: no read may call it withdrawn.
      try {
        const { paused, items } = await queue(sessionId, { kind: "read" });
        const held = paused
          ? PAUSED_TASK
          : items.some(
                (item) =>
                  item.mine &&
                  item.inputId !== inputId &&
                  item.payload?.source === source &&
                  item.status === "queued",
              )
            ? BUSY_TASK
            : undefined;
        if (held && unattended(source))
          settle(sessionId, inputId, { status: "skipped", message: held });
        else await this.enqueue(input);
      } catch (error) {
        const revoked = (error as { code?: unknown } | null)?.code === sessionAccessRevoked;
        settle(
          sessionId,
          inputId,
          revoked
            ? { status: "unavailable" }
            : { status: "failed", message: error instanceof Error ? error.message : String(error) },
        );
      } finally {
        running.delete(inputId);
      }
      return outcome;
    },
    /** Take back a message that is still waiting. False: it has gone to its runtime. */
    async withdraw(sessionId: string, clientMessageId: string): Promise<boolean> {
      const inputId = inputIdOf(clientMessageId);
      const { items, generation, version: expected } = await queue(sessionId, { kind: "read" });
      const item = items.find((entry) => entry.mine && entry.inputId === inputId);
      if (item?.status !== "queued") return false;
      await queue(sessionId, { kind: "cancel", id: item.id, generation, expected });
      settle(sessionId, inputId, { status: "withdrawn" });
      return true;
    },
    resume,
    close() {
      closed = true;
      for (const [id, session] of waiting)
        for (const inputId of [...session.keys()]) settle(id, inputId, { status: "unconfirmed" });
      clearTimeout(retryStartup);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
