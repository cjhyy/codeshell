/**
 * One way to submit a Session input, shared by the desktop window, the phone
 * and the Hub.
 *
 * An input is answered when it is accepted, not when its turn ends. Every
 * submission ends in one of three receipts: accepted (its turn then ends on the
 * stream), rejected (it never became a message) or unknown (nothing proves
 * either; the client asks for the receipt and never sends again on its own).
 */
import { setTimeout as delay } from "node:timers/promises";
import type { SessionGoalAction, SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";

/** Translate only a validated, reserved user intent. mobileGoalBase is the
 * existing private Worker CAS field, shared across transports. */
export function goalRunFields(action: SessionGoalAction) {
  if (action.kind !== "startGoal") {
    const { kind: _kind, ...goalContinuation } = action;
    return { goalContinuation };
  }
  return { goal: action.objective, mobileGoalBase: action.expected };
}

export type SessionInputOutcome =
  | { status: "accepted" }
  | { status: "rejected"; message: string }
  | { status: "unknown"; error?: unknown };

export interface SessionInputSubmission {
  /** Durably claims the input, or answers for an earlier submission of it. */
  reserve(): Promise<{ token: string } | { receipt: SessionInputReceipt }>;
  dispatch(token: string): Promise<SessionInputOutcome>;
  reject(token: string, message: string): Promise<unknown>;
  receipt(token: string): Promise<SessionInputReceipt>;
}

/** The recorder can trail the acceptance notice while a first turn is still being written. */
const EVIDENCE_RETRY_MS = [25, 75, 150, 300, 600];
const NOT_ACCEPTED = "消息没有发送，请重试。";

export async function submitSessionInput(submission: SessionInputSubmission): Promise<{
  receipt: SessionInputReceipt;
  /** False when an earlier submission of the same input answered. */
  fresh: boolean;
  /** Why the outcome is unknown, when the dispatch said so. */
  error?: unknown;
}> {
  const claim = await submission.reserve();
  if ("receipt" in claim) return { receipt: claim.receipt, fresh: false };
  const { token } = claim;
  const outcome = await submission
    .dispatch(token)
    .catch((error): SessionInputOutcome => ({ status: "unknown", error }));
  let receipt = await submission.receipt(token);
  if (receipt.status === "unknown") {
    if (outcome.status === "rejected") {
      await submission.reject(token, outcome.message.trim() || NOT_ACCEPTED);
      receipt = await submission.receipt(token);
    } else if (outcome.status === "accepted") {
      for (const wait of EVIDENCE_RETRY_MS) {
        await delay(wait);
        receipt = await submission.receipt(token);
        if (receipt.status !== "unknown") break;
      }
    }
  }
  return {
    receipt,
    fresh: true,
    ...(outcome.status === "unknown" && outcome.error !== undefined && { error: outcome.error }),
  };
}

export interface SessionInputProgress {
  /** Validated Goal intent carried only by a reserved submission. */
  readonly goal?: SessionGoalAction;
  /** A targeted Stop is at the worker. Wait for its decision before handing off. */
  pendingStop?(): Promise<void> | undefined;
  /** Call right before the producer may record the input. */
  handedOff(): void;
  /** The input is recorded and its turn has started. */
  accepted(): void;
}

/**
 * Runs a producer that answers when its turn ends, and settles at acceptance.
 * A producer that ends without accepting has not recorded the input. An error
 * after the hand-off proves that only if `answered` says the producer sent it.
 */
export function awaitInputAcceptance(
  produce: (progress: SessionInputProgress) => Promise<unknown>,
  answered: (error: unknown) => boolean = () => false,
): Promise<SessionInputOutcome> {
  return new Promise((resolve) => {
    let handedOff = false;
    const failed = (error: unknown) =>
      resolve(
        !handedOff || answered(error)
          ? { status: "rejected", message: messageOf(error) }
          : { status: "unknown", error },
      );
    Promise.resolve()
      .then(() =>
        produce({
          handedOff: () => {
            handedOff = true;
          },
          accepted: () => resolve({ status: "accepted" }),
        }),
      )
      .then((value) => {
        const result = value as {
          reason?: unknown;
          replayed?: unknown;
          text?: unknown;
        } | null;
        if (result?.replayed || result?.reason === "replay_incomplete")
          resolve({ status: "unknown" });
        else resolve({ status: "rejected", message: messageOf(result?.text) });
      })
      .catch(failed);
  });
}

function messageOf(value: unknown): string {
  const text = value instanceof Error ? value.message : value;
  return (typeof text === "string" && text.replace(/^ERROR:\s*/, "").trim()) || NOT_ACCEPTED;
}

export class SessionCommandStopped extends Error {
  readonly code = "SESSION_COMMAND_STOPPED";
  constructor() {
    super("已停止，消息没有发送。");
  }
}

export interface SessionCommandSlot {
  pendingStop(): Promise<void> | undefined;
  /** Throws if Stop was pressed before the hand-off. */
  assertCurrent(): void;
  /** The producer has the command; the next one may start. Never held while a model runs. */
  release(): void;
}

type Waiting = {
  stopped: boolean;
  done: Promise<void>;
  stops: Set<Promise<void>>;
  leave(): void;
};

/** Keeps each Session's commands in arrival order up to their hand-off. */
export class SessionCommandQueue {
  private readonly lanes = new Map<string, Waiting[]>();

  /** `hold` keeps the Session's waiting messages from starting by themselves. */
  constructor(private readonly hold?: (sessionId: string) => void) {}

  /** Sessions with a command that was not handed off yet. */
  get size(): number {
    return this.lanes.size;
  }

  /** The command itself decides, with `assertCurrent`, whether a Stop drops it. */
  async run<T>(sessionId: string, command: (slot: SessionCommandSlot) => Promise<T>): Promise<T> {
    const slot = await this.enter(sessionId);
    try {
      return await command(slot);
    } finally {
      slot.release();
    }
  }

  /** A slot for a command another process carries out. `limitMs` bounds a lost release. */
  async lease(sessionId: string, limitMs: number, onExpire?: () => void) {
    const slot = await this.enter(sessionId);
    let released = false;
    const timer = setTimeout(() => {
      released = true;
      slot.release();
      onExpire?.();
    }, limitMs);
    timer.unref?.();
    return {
      pendingStop: slot.pendingStop,
      renew: () => {
        if (released) return false;
        try {
          slot.assertCurrent();
        } catch (error) {
          if (error instanceof SessionCommandStopped) return false;
          throw error;
        }
        timer.refresh();
        return true;
      },
      assertCurrent: () => {
        if (released) throw new SessionCommandStopped();
        slot.assertCurrent();
      },
      release: () => {
        released = true;
        clearTimeout(timer);
        slot.release();
      },
    };
  }

  /**
   * Capture only commands already waiting when Stop arrived. A targeted Stop
   * runs immediately, but cannot discard those commands until Core confirms
   * the turn. A stop of one input never affects the rest of the Session.
   * Every other Stop holds the Session's queue, whichever client it came from.
   * Settle on every reply, error or disconnect.
   */
  beginStop(params: {
    sessionId?: unknown;
    expectedRunId?: unknown;
    expectedClientMessageId?: unknown;
    keepGoal?: unknown;
  }): ((result: unknown) => void) | undefined {
    const { sessionId, expectedRunId, expectedClientMessageId, keepGoal } = params;
    if (typeof sessionId !== "string" || expectedClientMessageId !== undefined) return;
    // Interrupt-and-send ends the turn to go straight on with what is waiting.
    if (keepGoal !== true) this.hold?.(sessionId);
    if (expectedRunId === undefined) {
      this.stop(sessionId);
      return;
    }
    const targets = [...(this.lanes.get(sessionId) ?? [])];
    if (!targets.length) return;
    let resolve!: () => void;
    const decision = new Promise<void>((settle) => {
      resolve = settle;
    });
    for (const entry of targets) entry.stops.add(decision);
    return (result: unknown) => {
      for (const entry of targets) {
        if (!entry.stops.delete(decision)) continue;
        if ((result as { stopped?: unknown } | undefined)?.stopped === true) {
          entry.stopped = true;
          entry.leave();
        }
      }
      resolve();
    };
  }

  /** Stop never waits: commands not handed off yet will not be sent, nor hold up later ones. */
  stop(sessionId: string): boolean {
    const pending = [...(this.lanes.get(sessionId) ?? [])];
    for (const waiting of pending) {
      waiting.stopped = true;
      waiting.leave();
    }
    return pending.length > 0;
  }

  private async enter(sessionId: string): Promise<SessionCommandSlot> {
    const lane = this.lanes.get(sessionId) ?? [];
    this.lanes.set(sessionId, lane);
    let resolve!: () => void;
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    const entry: Waiting = {
      stopped: false,
      stops: new Set(),
      done,
      leave: () => {
        const at = lane.indexOf(entry);
        if (at < 0) return;
        entry.stops.clear();
        lane.splice(at, 1);
        if (!lane.length) this.lanes.delete(sessionId);
        resolve();
      },
    };
    const ahead = lane.map((waiting) => waiting.done);
    lane.push(entry);
    await Promise.race([Promise.all(ahead), done]);
    return {
      pendingStop: () => {
        if (!entry.stops.size || entry.stopped) return;
        return Promise.race([entry.done, ...entry.stops]);
      },
      assertCurrent: () => {
        if (entry.stopped) throw new SessionCommandStopped();
      },
      release: entry.leave,
    };
  }
}
