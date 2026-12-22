import { createHash, randomUUID } from "node:crypto";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import type { DirectoryAnswer } from "./session-directory-query.js";

type Request = SessionV3Params<"session-v2/sessions/queue">;
type Snapshot = SessionV3Result<"session-v2/sessions/queue">;
type Entry = Omit<Snapshot["items"][number], "mine"> & {
  principal: string;
  token?: string;
  goal?: boolean;
  relayInput?: string;
};
type Row = { version: number; paused: number; entries: string };

// The directory writer owns the transaction. Only the original authenticated
// principal can get execution parameters. Never broadcast a claim token.
export function sessionQueue(
  db: StorageDatabase, request: Request, incarnation: string, principal: string,
  now: number, busy: boolean, permit?: Int32Array,
): DirectoryAnswer {
  const { sessionId, hostId, action } = request;
  const generation = createHash("sha256").update(JSON.stringify([hostId, sessionId, incarnation])).digest("hex");
  const key = [sessionId, incarnation];
  const row = db.get<Row>("SELECT version, paused, entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?", key);
  let version = row?.version ?? 0;
  let paused = !!row?.paused;
  const entries: Entry[] = row ? JSON.parse(row.entries) : [];
  const result = (token?: string): DirectoryAnswer => {
    const snapshot: Snapshot = {
      hostId, sessionId, generation, version, paused,
      ...(token && { token }),
      items: entries.map(({ id, inputId, text, payload, createdAt, status, principal: owner }) => ({
        id, inputId, text, createdAt, status, mine: owner === principal,
        ...(owner === principal && payload && { payload }),
      })),
    };
    return { kind: "result", result: snapshot };
  };
  const receipt = (inputId: string) => db.get<{ turnId: string | null; principal: string; rejection: string | null }>(
    "SELECT turnId, principal, rejection FROM session_inputs WHERE sessionId=? AND incarnation=? AND inputId=?",
    [...key, inputId],
  );
  // A process can die after acceptance but before acknowledging the queue.
  // Reconcile from the same database. Absence is never evidence of non-delivery.
  const save = () => {
    db.run("INSERT OR REPLACE INTO session_turn_queue VALUES (?, ?, ?, ?, ?)",
      [...key, ++version, Number(paused), JSON.stringify(entries)]);
  };
  if (action.kind === "read") {
    const count = entries.length;
    for (let i = count - 1; i >= 0; --i) {
      const e = entries[i]!;
      if (e.status !== "unconfirmed") continue;
      const accepted = receipt(e.relayInput ?? e.inputId);
      if (accepted?.turnId && accepted.principal === e.principal) entries.splice(i, 1);
    }
    if (count !== entries.length) save();
    return result();
  }
  if (action.generation !== generation) return { kind: "conflict" };
  if ("expected" in action && action.expected !== version) return { kind: "conflict" };
  const index = "id" in action ? entries.findIndex(e => e.id === action.id) : -1;
  const current = entries[index];
  let issued: string | undefined;
  switch (action.kind) {
    case "enqueue": {
      const { item } = action;
      if (entries.length >= 20 || (!item.text.trim() && !item.payload)) return { kind: "invalid" };
      if (receipt(item.inputId) || db.get("SELECT 1 FROM session_queue_keys WHERE sessionId=? AND incarnation=? AND (id=? OR inputId=?)",
        [...key, item.id, item.inputId])) return { kind: "conflict" };
      const goal = action.priority === "goal";
      if (goal && entries.some(e => e.goal)) return { kind: "conflict" };
      const entry: Entry = { ...item, createdAt: now, status: "queued", principal, goal };
      if (goal) entries.unshift(entry);
      else entries.push(entry);
      // Keep the complete projection within a single bounded transport frame.
      if (Buffer.byteLength(JSON.stringify(entries)) > 768 * 1024) return { kind: "invalid" };
      break;
    }
    case "pause":
    case "resume":
      paused = action.kind === "pause";
      break;
    case "cancel":
      if (!current || (current.status === "unconfirmed" && current.principal !== principal))
        return { kind: "conflict" };
      entries.splice(index, 1);
      break;
    case "retry":
      // Only an explicit action by the sender may retry an uncertain offer.
      // Never turn a reserved input or a grouped submission into a new send.
      if (!current || current.principal !== principal || current.status !== "unconfirmed" ||
          current.token || current.relayInput || receipt(current.inputId)) return { kind: "conflict" };
      delete current.token;
      current.status = "queued";
      break;
    case "move":
      if (!current || action.to >= entries.length ||
          entries.slice(Math.min(index, action.to), Math.max(index, action.to) + 1)
            .some(e => e.status !== "queued" || e.goal)) return { kind: "conflict" };
      entries.splice(index, 1);
      entries.splice(action.to, 0, current);
      break;
    case "claim":
      if (!current || current.principal !== principal || current.status !== "queued" ||
          paused || receipt(current.inputId)) return { kind: "conflict" };
      if (action.mode === "send" && (busy || index !== 0)) return { kind: "busy" };
      // Commit the fence BEFORE an adapter or a submit transport can run.
      issued = randomUUID();
      if (action.relay) {
        if (action.mode !== "send" || current.goal || action.relay.some((id, i) => {
          const e = entries[i + 1];
          return !e || e.id !== id || e.goal || e.status !== "queued" ||
            e.principal !== principal || receipt(e.inputId);
        })) return { kind: "conflict" };
        for (const e of entries.slice(0, action.relay.length + 1)) {
          e.token = issued;
          e.relayInput = current.inputId;
          e.status = "unconfirmed";
        }
      } else {
        current.token = issued;
        current.status = "unconfirmed";
      }
      break;
    case "resolve":
      if (!current || current.principal !== principal || current.token !== action.token)
        return { kind: "conflict" };
      if (action.outcome === "queued" && receipt(current.inputId)) return { kind: "conflict" };
      for (let i = entries.length - 1; i >= 0; --i) {
        const e = entries[i]!;
        if (e.token !== action.token) continue;
        if (action.outcome === "delivered") entries.splice(i, 1);
        else {
          e.status = action.outcome;
          delete e.token;
          if (action.outcome === "queued") delete e.relayInput;
        }
      }
      break;
  }
  if (permit && Atomics.compareExchange(permit, 0, 0, 1) !== 0) return { kind: "denied" };
  if (action.kind === "enqueue")
    db.run("INSERT INTO session_queue_keys VALUES (?, ?, ?, ?)", [...key, action.item.id, action.item.inputId]);
  save();
  return result(issued);
}
