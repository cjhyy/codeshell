import { EXTERNAL_RUNTIME_SUBMISSION_STOPPED } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import type { ExternalRuntimeTurnOutcome } from "./external-runtime-receipt.js";

export interface QueuedSubmissionReplay {
  operationId: string;
  read(assertCurrent: () => void): Promise<ExternalRuntimeTurnOutcome>;
}

export interface ExternalRuntimeQueuedTurn {
  generation: number;
  countAsUserTurn: boolean;
  cancel?(error?: Error): void;
  observeAcceptance?(operationId: string): void;
}

interface WriterSlot {
  work?: {
    run(): Promise<void>;
    fail(error: unknown): void;
  };
}

/** Keep request closures out of the tail callback so an emptied slot is inert. */
function appendWriterSlot(entry: ExternalRuntimeLiveSession, slot: WriterSlot): void {
  const execute = async () => {
    if (!slot.work) return;
    try {
      if (entry.delegatedStop) await entry.delegatedStop;
    } catch (error) {
      slot.work?.fail(error);
      return;
    }
    await slot.work?.run();
  };
  entry.turnTail = entry.turnTail.then(execute, execute);
}

/** Keep the writer tail intact while a queued duplicate reads the committed input. */
export function queueExternalRuntimeTurn(
  entry: ExternalRuntimeLiveSession,
  generation: number,
  countAsUserTurn: boolean,
  runTurn: () => Promise<ExternalRuntimeTurnOutcome>,
  afterSubmission: () => void,
  replay?: QueuedSubmissionReplay,
): Promise<ExternalRuntimeTurnOutcome> {
  const result = Promise.withResolvers<ExternalRuntimeTurnOutcome>();
  const slot: WriterSlot = {
    work: {
      run: async () => {
        detach();
        try {
          result.resolve(await runTurn());
        } catch (error) {
          result.reject(error);
        }
      },
      fail: (error) => {
        detach();
        result.reject(error);
      },
    },
  };
  const queued: ExternalRuntimeQueuedTurn = {
    generation,
    countAsUserTurn,
    cancel: (error) => {
      detach();
      if (error) result.reject(error);
      else result.resolve({ ok: false, reason: "aborted_streaming", streamed: true });
    },
  };
  const detach = () => {
    slot.work = undefined;
    queued.cancel = undefined;
    queued.observeAcceptance = undefined;
    entry.queuedTurns.delete(queued);
  };
  if (replay) {
    queued.observeAcceptance = (operationId) => {
      if (operationId !== replay.operationId || generation !== entry.lifecycle.interruptGeneration)
        return;
      detach();
      try {
        result.resolve(
          replay.read(() => {
            if (!entry.lifecycle.active || generation !== entry.lifecycle.interruptGeneration)
              throw Object.assign(
                new Error("External submission stopped while awaiting its receipt"),
                {
                  code: EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
                },
              );
          }),
        );
      } catch (error) {
        result.reject(error);
      }
    };
  }

  entry.queuedTurns.add(queued);
  entry.pendingSubmissions++;
  appendWriterSlot(entry, slot);
  return result.promise.finally(() => {
    entry.pendingSubmissions--;
    afterSubmission();
  });
}
