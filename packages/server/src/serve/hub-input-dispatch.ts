import type { SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
import {
  awaitInputAcceptance,
  SessionCommandQueue,
  type SessionCommandSlot,
  type SessionInputOutcome,
  submitSessionInput,
} from "@cjhyy/code-shell-host/session-v2";

/** One Session input on its way through the Hub's worker routing. */
export type InputDispatch = {
  pendingStop(): Promise<void> | undefined;
  checkDispatch(): string | undefined;
  workerParams: Record<string, unknown>;
  /** Called right before the worker receives the run. */
  dispatched(requestId: string): void;
  rejection?: string;
};

/** What the worker says about one Session input it was handed. */
type InputAnswer = {
  accepted(): void;
  ended(result: unknown): void;
  failed(error: Error): void;
};

type HubRun = {
  token: string;
  params: Record<string, unknown>;
  workerParams: Record<string, unknown>;
  checkDispatch(): string | undefined;
  /** Records the refusal, if any, and reads the durable receipt. */
  finish(rejection?: string): { receipt: SessionInputReceipt };
};

/** The worker replied to the run with an error: it has finished with the input. */
class InputRefused extends Error {}
/** A worker that says nothing leaves the input unknown; the tab asks for the receipt. */
const INPUT_ANSWER_MS = 30_000;

/** Hands Session inputs to the worker in order and answers each at acceptance. */
export class HubInputDispatcher {
  private readonly answers = new Map<string, InputAnswer>();
  private readonly commands: SessionCommandQueue;

  constructor(holdQueue?: (sessionId: string) => void) {
    this.commands = new SessionCommandQueue(holdQueue);
  }

  accepted(requestId: string) {
    this.answers.get(requestId)?.accepted();
  }

  /** The worker's reply to a request; other requests are ignored. */
  replied(message: { id?: unknown; result?: unknown; error?: unknown }) {
    const answer = this.answers.get(String(message.id));
    if (!answer) return;
    this.answers.delete(String(message.id));
    if (message.error)
      answer.failed(
        new InputRefused(String((message.error as { message?: unknown }).message ?? "")),
      );
    else answer.ended(message.result);
  }

  workerLost(message: string) {
    for (const answer of [...this.answers.values()]) answer.failed(new Error(message));
    this.answers.clear();
  }

  /** A targeted Stop settles with its own worker reply, even if its tab leaves. */
  beginStop(params: Record<string, unknown>) {
    return this.commands.beginStop(params);
  }

  /** `handedOff` settles once the worker has the input; `receipt` once it answered. */
  submit(run: HubRun, route: (input: InputDispatch) => Promise<void>) {
    let handedOff!: () => void;
    const handOff = new Promise<void>((resolve) => {
      handedOff = resolve;
    });
    const submission = this.commands.run(String(run.params.sessionId), (slot) =>
      submitSessionInput({
        reserve: async () => ({ token: run.token }),
        dispatch: () => this.dispatch(run, route, slot, handedOff),
        reject: async (_token, message) => run.finish(message),
        receipt: async () => run.finish().receipt,
      }),
    );
    return { handedOff: handOff, receipt: submission.then(({ receipt }) => receipt) };
  }

  private dispatch(
    run: HubRun,
    route: (input: InputDispatch) => Promise<void>,
    slot: SessionCommandSlot,
    handedOff: () => void,
  ): Promise<SessionInputOutcome> {
    let requestId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = awaitInputAcceptance(
      (progress) =>
        new Promise((ended, failed) => {
          const input: InputDispatch = {
            workerParams: run.workerParams,
            pendingStop: slot.pendingStop,
            checkDispatch() {
              const rejection = run.checkDispatch();
              if (rejection) return rejection;
              try {
                slot.assertCurrent();
              } catch (error) {
                return (error as Error).message;
              }
            },
            dispatched: (workerRequestId) => {
              requestId = workerRequestId;
              this.answers.set(requestId, { accepted: progress.accepted, ended, failed });
              progress.handedOff();
              slot.release();
              handedOff();
            },
          };
          void route(input).then(() => {
            if (!requestId)
              failed(new Error(input.rejection ?? "发送前连接或工作区已改变，请重试。"));
          }, failed);
        }),
      (error) => error instanceof InputRefused,
    );
    const limit = new Promise<SessionInputOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ status: "unknown" }), INPUT_ANSWER_MS);
      timer.unref?.();
    });
    return Promise.race([outcome, limit]).finally(() => {
      clearTimeout(timer);
      if (requestId) this.answers.delete(requestId);
    });
  }
}
