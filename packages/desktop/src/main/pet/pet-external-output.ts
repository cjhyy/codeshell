import { sessionsRoot } from "@cjhyy/code-shell-core";
import {
  outputHistoryEvents,
  readOutputJournal,
  type OutputJournalFrame,
} from "@cjhyy/code-shell-core/internal";

const PAGE_BYTES = 128 * 1024;
const MAX_PAGES = 64;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

/** Proof that an external runtime accepted one input. */
export interface PetExternalReceipt {
  operationId: string;
  sessionId: string;
  /** The accepted input event, which is also the output journal's run id. */
  turnId: string;
  outputReferenced?: true;
}

/** Read one accepted run's complete text from a frozen, verified journal prefix. */
export function readPetExternalOutput(
  receipt: PetExternalReceipt,
  storageDir = sessionsRoot(),
): string | undefined {
  let after: string | undefined;
  let through: string | undefined;
  let anchored = false;
  let bytes = 0;
  const chunks: string[] = [];
  let parts: OutputJournalFrame[] = [];
  try {
    for (let index = 0; index < MAX_PAGES; index++) {
      const page = readOutputJournal(storageDir, receipt.sessionId, {
        after,
        through,
        maxBytes: PAGE_BYTES,
      });
      if (page.status !== "ok") return undefined;
      for (const frame of page.frames) {
        if (frame.runId !== receipt.turnId) continue;
        if (frame.fragment) {
          parts.push(frame);
          if (frame.fragment.index + 1 !== frame.fragment.total) continue;
        }
        const event = frame.event ?? outputHistoryEvents(parts)[0];
        parts = [];
        if (!event) return undefined;
        if (!anchored) {
          if (
            event.type !== "session_user_message" ||
            event.sessionId !== receipt.sessionId ||
            event.clientMessageId !== receipt.operationId
          )
            return undefined;
          anchored = true;
        } else if (event.type === "text_delta") {
          if (typeof event.text !== "string") return undefined;
          bytes += Buffer.byteLength(event.text);
          if (bytes > MAX_TEXT_BYTES) return undefined;
          chunks.push(event.text);
        } else if (event.type === "turn_complete" && !event.agentId) {
          return event.reason === "completed" ? chunks.join("") : undefined;
        }
      }
      if (page.complete || !page.next || page.next === after || !page.through) break;
      after = page.next;
      through = page.through;
    }
  } catch {
    // Damage, an expired range or a racing storage replacement leaves an unknown result.
  }
  return undefined;
}
