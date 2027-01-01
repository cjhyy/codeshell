import { SessionManager } from "@cjhyy/code-shell-core";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { createHash } from "node:crypto";
import {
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

const explanations = {
  paused: "已排队，队列已暂停。请在桌面恢复队列，无需重复发送。",
  prior: "已排队，队首消息的送达情况待确认。请在桌面核对。",
  other: "已排队，队首消息需由其他设备处理。请在原设备继续或移除队首消息。",
  question: "已排队，目标正在等待回答。请先在桌面回答当前问题，队列随后会继续。",
  rejected: "会话拒绝了这条消息，请查看会话状态后重试。",
  unconfirmed: "消息送达情况暂不明确，请先在会话中核对，勿重复发送。",
};
type Reason = keyof typeof explanations;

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
  dispatch(...args: [...Parameters<NativeInputDispatch>, boolean]): Promise<unknown>;
}) {
  const { sessions, authority } = deps;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const active = new Map<string, Promise<void>>();
  const publishing = new Set<string>();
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

  // Delivery may wait for the native gateway to reconnect. Never hold a
  // Session claim or the startup scan while the outbox is unavailable.
  function report(snapshot: Snapshot, item: Item, reason: Reason) {
    if (!deps.notify || item.payload?.lastNotice === reason) return;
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
    const snapshot = await queue(sessionId, { kind: "read" });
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
        (params, ctx) => deps.dispatch(params, ctx, payload?.fromOwner === true),
        answer,
      );
      if (receipt.status === "accepted") outcome = "delivered";
      else if (receipt.status === "rejected") outcome = "rejected";
    } catch {
      // Leave the result unconfirmed. A late receipt can still resolve it.
    } finally {
      outcomes(await queue(sessionId, { kind: "resolve", generation, id, token, outcome }));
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
        if (error?.code !== sessionAccessRevoked && deps.ready()) wake(id, 2000);
      })
      .finally(() => active.delete(id));
    active.set(id, sending);
    return sending;
  }

  async function resume() {
    if (closed) return;
    clearTimeout(retryStartup);
    try {
      for (const id of await sessions.pendingQueues(authority)) await drain(id);
    } catch {
      if (!closed) retryStartup = setTimeout(resume, 2000).unref();
    }
  }

  return {
    async enqueue({ sessionId, clientMessageId, text, fromOwner }: BoundSessionInput) {
      const key = sessionV3["session-v2/sessions/getInputReceipt"].params.shape.inputId;
      const inputId = key.safeParse(clientMessageId).success
        ? clientMessageId
        : "im-" + createHash("sha256").update(clientMessageId).digest("hex");
      let snapshot = await queue(sessionId, { kind: "read" });
      const { items, generation } = snapshot;
      const prior = items.find((item) => item.inputId === inputId);
      if (prior) {
        if (!prior.mine || prior.text !== text || prior.status !== "queued")
          throw Error("消息已登记，请查看会话中的送达状态。");
      } else {
        const answer = openAnswer(sessionId);
        if (answer && items.some((item) => item.status !== "rejected"))
          return "当前目标正在等你回答，队首还有消息。这条回答未入队，请在桌面处理队列后再回答。";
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
    resume,
    close() {
      closed = true;
      clearTimeout(retryStartup);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
