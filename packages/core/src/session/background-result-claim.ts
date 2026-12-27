import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { TranscriptEvent } from "../types.js";
import { logger } from "../logging/logger.js";
import type { ResultEnvelope } from "../tool-system/builtin/agent-notifications.js";
import {
  currentProcessMark,
  parseProcessMark,
  processMarkStatus,
  type ProcessMark,
} from "../utils/process-identity.js";

type Owner = { token: string; process: ProcessMark };
type StoredResult = ResultEnvelope & { claimedBy?: Owner };
type Mutate = (update: (rows: StoredResult[]) => StoredResult[] | undefined) => void;

/** Read one transcript line at a time. A full disk can tear the final
 * append, leaving every earlier complete receipt intact. */
function* history(fd: number) {
  const chunk = Buffer.allocUnsafe(65536);
  let partial = "";
  for (;;) {
    const size = readSync(fd, chunk, 0, chunk.length, null);
    if (!size && !partial) return;
    // Receipt fields are ASCII. Keeping each byte intact lets a read end
    // anywhere inside the UTF-8 content of a message.
    const lines = (partial + chunk.toString("latin1", 0, size) + (size ? "" : "\n")).split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      if (!line) continue;
      let event: TranscriptEvent;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      yield event;
    }
  }
}

/** A failed unlink must not rerun a turn after the writer dies. Only an
 * engine-written injected input followed by model output in that turn proves
 * delivery. Never infer it from text supplied by a user, tool or model. */
function deliveredIds(mailbox: string): Set<string> {
  const ids = new Set<string>();
  const path = join(dirname(mailbox), "transcript.jsonl");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ids;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw Error("Invalid Session transcript");
    const pending = new Map<number, string[]>();
    for (const event of history(fd)) {
      if (event?.type !== "message" || !Number.isSafeInteger(event.turnNumber)) continue;
      const data = event.data;
      if (
        data?.role === "user" &&
        data.injected === true &&
        Array.isArray(data.backgroundResultIds)
      ) {
        pending.set(event.turnNumber, data.backgroundResultIds);
      } else if (data?.role === "assistant") {
        for (const id of pending.get(event.turnNumber) ?? []) ids.add(id);
        pending.delete(event.turnNumber);
      }
    }
    return ids;
  } finally {
    closeSync(fd);
  }
}

/** Both reservation and settlement are id mutations inside the same mailbox
 * lock as enqueue. A reader's old in-memory snapshot grants no right to run. */
export function claimStoredResults(
  path: string,
  results: ResultEnvelope[],
  mutate: Mutate,
): { granted: Set<string>; gone: Set<string>; settle: (accepted: boolean) => void } {
  const owner = { token: randomUUID(), process: currentProcessMark() };
  const granted = new Set<string>();
  const gone = new Set(results.map(({ id }) => id));
  let receipts: Set<string> | undefined;
  mutate((rows) => {
    const next: StoredResult[] = [];
    let changed = false;
    for (const row of rows) {
      if (!gone.has(row.id)) {
        next.push(row);
        continue;
      }
      if (row.claimedBy) {
        const mark = parseProcessMark(row.claimedBy.process);
        if (!mark || processMarkStatus(mark) !== "dead") {
          next.push(row);
          gone.delete(row.id);
          continue;
        }
        receipts ??= deliveredIds(path);
        if (receipts.has(row.id)) {
          changed = true;
          continue;
        }
      }
      gone.delete(row.id);
      granted.add(row.id);
      next.push({ ...row, claimedBy: owner });
      changed = true;
    }
    return changed ? next : undefined;
  });

  function settle(accepted: boolean, delay = 200) {
    try {
      mutate((rows) => {
        const next: StoredResult[] = [];
        let changed = false;
        for (const row of rows) {
          if (row.claimedBy?.token !== owner.token) next.push(row);
          else {
            changed = true;
            if (!accepted) {
              const unclaimed = { ...row };
              delete unclaimed.claimedBy;
              next.push(unclaimed);
            }
          }
        }
        return changed ? next : undefined;
      });
    } catch (error) {
      if (delay === 200)
        logger.warn("notification_queue.settlement_retry", { error: String(error) });
      setTimeout(() => settle(accepted, Math.min(delay * 2, 10000)), delay).unref?.();
    }
  }
  return { granted, gone, settle };
}
