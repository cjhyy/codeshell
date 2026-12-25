import { readFileSync } from "node:fs";
import type { TranscriptEvent } from "../types.js";
import { linkWriteActions, type OperationReceipt } from "./schema.js";

interface WriteCall {
  service: string;
  action: string;
  /** The call ran within these bounds; one with no recorded reply has no end. */
  since: number;
  until: number;
  reply?: unknown;
}

/**
 * Whether a Session's transcript asks for a write that nothing on disk settles.
 *
 * `unresolved` holds every Session's unresolved receipts, or undefined when they are unreadable.
 * Only the ledger key can name a receipt's owner, so a call is matched to one by the receipt id
 * in its reply or, failing that, by action and time. Whatever cannot be ruled out counts as owed,
 * a transcript that cannot be read included.
 */
export function transcriptMayOweVerification(
  file: string,
  unresolved: readonly OperationReceipt[] | undefined,
): boolean {
  let calls: WriteCall[];
  try {
    calls = writeCalls(readFileSync(file, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return calls.some((call) => {
    const { settled, receiptId } = outcome(call.reply);
    if (settled) return false;
    if (!unresolved) return true;
    return unresolved.some((receipt) =>
      receiptId
        ? receipt.id === receiptId
        : receipt.service === call.service &&
          receipt.action === call.action &&
          receipt.createdAt <= call.until &&
          receipt.updatedAt >= call.since,
    );
  });
}

function writeCalls(transcript: string): WriteCall[] {
  const calls: WriteCall[] = [];
  const open = new Map<unknown, WriteCall>();
  // External runtimes record a call only once it returns, so its own timestamp is no lower
  // bound. The close of the previous turn is, and so is the message that opened this one.
  let since = 0;
  let opened = false;
  for (const line of transcript.split("\n")) {
    const link = line.includes('"LinkAction"');
    if (!link && !line.includes('"type":"turn_boundary"') && !line.includes('"role":"user"'))
      continue;
    let event: TranscriptEvent;
    try {
      event = JSON.parse(line);
    } catch (error) {
      if (link) throw error;
      continue;
    }
    const { type, timestamp, data } = event;
    if (type === "turn_boundary") {
      since = timestamp;
      opened = false;
    } else if (type === "message" && data.role === "user" && !opened) {
      since = timestamp;
      opened = true;
    } else if (type === "tool_use" && data.toolName === "LinkAction") {
      const args = data.args as { provider?: unknown; action?: unknown } | undefined;
      // LinkAction itself accepts padded and mixed-case names.
      const service = String(args?.provider).trim().toLowerCase();
      const action = String(args?.action).trim();
      if (!linkWriteActions.has(`${service}.${action}`)) continue;
      const call = { service, action, since, until: Infinity };
      calls.push(call);
      open.set(data.toolCallId, call);
    } else if (type === "tool_result") {
      const call = open.get(data.toolCallId);
      if (call) Object.assign(call, { until: timestamp, reply: data.result });
    }
  }
  return calls;
}

/** What a LinkAction reply proves about the write it was asked for. */
function outcome(reply: unknown): { settled: boolean; receiptId?: string } {
  try {
    const { kind, operation } = JSON.parse(reply as string);
    // Without a receipt, only an error can hide a write that was already sent.
    if (!operation) return { settled: typeof kind === "string" && kind !== "error" };
    return {
      settled: operation.state === "verified" || !operation.attemptId,
      receiptId: operation.id,
    };
  } catch {
    return { settled: false };
  }
}
