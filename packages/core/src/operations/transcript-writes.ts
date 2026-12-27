import { readFileSync } from "node:fs";
import type { TranscriptEvent } from "../types.js";
import { linkWriteActions, type OperationReceipt } from "./schema.js";

/** Starts the public name of every native plugin's tool; see `nativeToolName`. */
const PLUGIN_TOOL = "plugin__";

interface WriteCall {
  /** Absent for a plugin's tool: what it asked Core to do on its behalf is not recorded. */
  write?: { service: string; action: string };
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
 * in its reply or, failing that, by action and time. A plugin's tool may have had Core make the
 * write for it, which leaves time alone to go by. Whatever cannot be ruled out counts as owed, a
 * transcript that cannot be read included.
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
  return calls.some(({ write, since, until, reply }) => {
    // A plugin words its own reply, so nothing in it settles a write.
    const { settled, receiptId } = write ? outcome(reply) : { settled: false };
    if (settled) return false;
    if (!unresolved) return true;
    return unresolved.some((receipt) =>
      receiptId
        ? receipt.id === receiptId
        : (!write || (receipt.service === write.service && receipt.action === write.action)) &&
          receipt.createdAt <= until &&
          receipt.updatedAt >= since,
    );
  });
}

function writeCalls(transcript: string): WriteCall[] {
  const calls: WriteCall[] = [];
  const open = new Map<unknown, WriteCall>();
  // A fork opens with copies of its source's events; the writes among them stay the source's.
  let forkedAt = 0;
  // External runtimes record a call only once it returns, so its own timestamp is no lower
  // bound. The close of the previous turn is, and so is the message that opened this one.
  let since = 0;
  let opened = false;
  for (const line of transcript.split("\n")) {
    const tool = line.includes('"LinkAction"') || line.includes(`"${PLUGIN_TOOL}`);
    if (
      !tool &&
      !line.includes('"type":"turn_boundary"') &&
      !line.includes('"role":"user"') &&
      !line.includes('"type":"session_meta"')
    )
      continue;
    let event: TranscriptEvent;
    try {
      event = JSON.parse(line);
    } catch (error) {
      if (tool) throw error;
      continue;
    }
    const { type, timestamp, data } = event;
    if (type === "session_meta") {
      if (data.forkedFrom) forkedAt = timestamp;
    } else if (type === "turn_boundary") {
      since = timestamp;
      opened = false;
    } else if (type === "message" && data.role === "user" && !opened) {
      since = timestamp;
      opened = true;
    } else if (type === "tool_use" && timestamp >= forkedAt) {
      const write = data.toolName === "LinkAction" ? requestedWrite(data.args) : undefined;
      if (!write && !String(data.toolName).startsWith(PLUGIN_TOOL)) continue;
      const call = { write, since, until: Infinity };
      calls.push(call);
      open.set(data.toolCallId, call);
    } else if (type === "tool_result") {
      const call = open.get(data.toolCallId);
      if (call) Object.assign(call, { until: timestamp, reply: data.result });
    }
  }
  return calls;
}

/** The write a LinkAction call asks for; undefined when it only reads. */
function requestedWrite(args: unknown): WriteCall["write"] {
  const { provider, action } = (args ?? {}) as { provider?: unknown; action?: unknown };
  // LinkAction itself accepts padded and mixed-case names.
  const write = {
    service: String(provider).trim().toLowerCase(),
    action: String(action).trim(),
  };
  return linkWriteActions.has(`${write.service}.${write.action}`) ? write : undefined;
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
