import { createHash, randomUUID } from "node:crypto";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import type { DirectoryAnswer } from "./session-directory-query.js";

type Request = SessionV3Params<"session-v2/sessions/queue">;
type Snapshot = SessionV3Result<"session-v2/sessions/queue">;
type Entry = Omit<Snapshot["items"][number], "mine"> & {
  dispatchId?: string;
  principal: string;
  grant?: string;
  token?: string;
  holder?: string;
  offered?: boolean;
  deliver?: "current";
  goal?: boolean;
  relayInput?: string;
  /** Only these items belong to the requested interrupt, never later arrivals. */
  guideRunId?: string;
};
type Row = { version: number; paused: number; entries: string };
const hasPending = (entries: Entry[]) => entries.some(e => e.status !== "rejected");
const generationOf = (hostId: string, sessionId: string, incarnation: string) =>
  createHash("sha256").update(JSON.stringify([hostId, sessionId, incarnation])).digest("hex");

// Only combine entries proven unsent. A pending append may yet be consumed
// by the interrupted turn. Its unread report or published injection decides.
function mergedGuide(group: Entry[]): Entry | undefined {
  const first = group[0];
  if (!first) return;
  if (group.length === 1) return first;
  const text = group.map(e => e.text).filter(Boolean).join("\n\n");
  const displayText = group.map(e => e.payload?.displayText ?? e.text).filter(Boolean).join("\n\n");
  if (text.length > 512 * 1024 || displayText.length > 512 * 1024) return;
  const payload = { ...first.payload };
  const attachments = group.flatMap(e => Array.isArray(e.payload?.attachments) ? e.payload.attachments : []);
  const uploads = group.flatMap(e => Array.isArray(e.payload?.uploadIds) ? e.payload.uploadIds : []);
  // Phone upload handles are bound to their original input id. Never rebind
  // them or silently drop files. Execution choices must agree as well.
  for (const e of group.slice(1)) {
    const other = e.payload;
    if (e.principal.startsWith("mobile:") && Array.isArray(other?.attachments) && other.attachments.length) return;
    for (const key of ["modelKey", "nativeConnectionId", "turnModel", "permissionMode", "bot"])
      if (JSON.stringify(other?.[key]) !== JSON.stringify(payload[key])) return;
  }
  if ("text" in payload) payload.text = text;
  if ("task" in payload) payload.task = text;
  if ("displayText" in payload || displayText !== text) payload.displayText = displayText;
  if (attachments.length) payload.attachments = attachments;
  if (uploads.length) payload.uploadIds = uploads;
  if (group.some(e => e.payload?.suppressGoal)) payload.suppressGoal = true;
  const merged = { ...first, text, payload };
  delete merged.offered;
  return merged;
}

type Merge = { from: Entry; targetId: string };

/** Follow an input that was combined into another to the one that carries its
 * text. Undefined: it was never combined, or what carried it was removed. */
export function mergedInput(
  db: StorageDatabase, session: [sessionId: string, incarnation: string], inputId: string, principal: string,
) {
  const next = (id: string) =>
    db.get<{ principal: string; targetId: string }>(
      "SELECT principal, targetId FROM session_queue_merges WHERE sessionId=? AND incarnation=? AND inputId=?",
      [...session, id],
    );
  let merge = next(inputId);
  if (!merge) return;
  if (merge.principal !== principal) return { kind: "conflict" as const };
  let { targetId } = merge;
  // A queue holds at most 20 entries, but successive guides can extend the chain.
  const seen = new Set([inputId]);
  while (!seen.has(targetId) && (merge = next(targetId))) {
    seen.add(targetId);
    ({ targetId } = merge);
  }
  const receipt = db.get<{
    operationId: string; inputId: string; token: string; turnId: string | null; rejection: string | null;
  }>(
    "SELECT operationId, inputId, token, turnId, rejection FROM session_inputs WHERE sessionId=? AND incarnation=? AND inputId=? AND principal=?",
    [...session, targetId, principal],
  );
  if (receipt) {
    const { operationId, inputId: carrier, ...outcome } = receipt;
    return { kind: "existing" as const, ...outcome, carrier: { operationId, inputId: carrier } };
  }
  const row = db.get<{ entries: string }>(
    "SELECT entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?",
    session,
  );
  // Still waiting: unknown, so its sender keeps asking instead of sending again.
  if ((JSON.parse(row?.entries ?? "[]") as Entry[]).some((e) => e.inputId === targetId))
    return { kind: "existing" as const, token: "", turnId: null, rejection: null };
}

function saveMerges(db: StorageDatabase, session: string[], merges: readonly Merge[]) {
  for (const { from, targetId } of merges)
    db.run("INSERT OR REPLACE INTO session_queue_merges VALUES (?, ?, ?, ?, ?)",
      [...session, from.inputId, from.principal, targetId]);
}

function combineGuides(entries: Entry[]): Merge[] {
  const run = entries.find(e => e.guideRunId)?.guideRunId;
  if (!run) return [];
  const group = entries.filter(e => e.guideRunId === run);
  if (group.length < 2 || group.some(e => e.status !== "queued" || e.held || e.token)) return [];
  const merged = mergedGuide(group);
  if (!merged) return [];
  entries.splice(entries.indexOf(group[0]!), 1, merged);
  for (const e of group.slice(1)) entries.splice(entries.indexOf(e), 1);
  return group.slice(1).map((from) => ({ from, targetId: merged.inputId }));
}

// The directory writer owns the transaction. Only the original authenticated
// principal can get execution parameters. Never broadcast a claim token.
export function sessionQueue(
  db: StorageDatabase,
  request: Request,
  incarnation: string,
  principal: string,
  now: number,
  canSend: (goalReply: boolean) => boolean,
  goalCleared: () => boolean,
  ownership?: {
    owner: string;
    active: string[];
    dispatchId?: string;
    hostClaim?: true;
    grant?: string;
    access?: { grant: string; principal: string }[];
    /** This Session's runtime starts only from an open window, and none is. */
    needsWindow?: boolean;
  },
  permit?: Int32Array,
): DirectoryAnswer {
  const { sessionId, hostId, action } = request;
  const generation = generationOf(hostId, sessionId, incarnation);
  const key = [sessionId, incarnation];
  const row = db.get<Row>(
    "SELECT version, paused, entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?",
    key,
  );
  let version = row?.version ?? 0;
  let paused = !!row?.paused;
  const entries: Entry[] = row ? JSON.parse(row.entries) : [];
  const copyable = (e: Entry) =>
    !!e.held &&
    e.status === "queued" &&
    !e.offered &&
    !e.token &&
    !e.relayInput &&
    !receipt(e.inputId) &&
    !!e.text.trim();
  let cleared: boolean | undefined;
  const staleAnswer = (entry: Entry) => entry.goal && (cleared ??= goalCleared());
  const result = (token?: string, copiedText?: string): DirectoryAnswer => {
    const snapshot: Snapshot = {
      hostId,
      sessionId,
      generation,
      version,
      paused,
      ...(token && { token }),
      ...(request.dispatchInfo === 1 && {
        dispatchInfo: 1 as const,
        ...(entries[0]?.dispatchId && { hostDispatch: true as const }),
      }),
      ...(request.accessInfo === 1 && { accessInfo: 1 as const }),
      ...(request.waitInfo === 1 && { waitInfo: 1 as const }),
      ...(copiedText !== undefined && { copiedText }),
      items: entries.map(
        (
          {
            id,
            inputId,
            text,
            payload,
            createdAt,
            status,
            principal: owner,
            token: held,
            relayInput,
            held: reason,
            deliver,
            offered,
            dispatchId,
          },
          i,
        ) => ({
          id,
          inputId,
          text,
          createdAt,
          status,
          mine: !reason && owner === principal,
          ...(reason &&
            request.accessInfo === 1 && {
              held: reason,
              ...(copyable(entries[i]!) && { copyable: true as const }),
            }),
          ...(status === "unconfirmed" && !held && { removable: true as const }),
          ...(!reason &&
            owner === principal &&
            !staleAnswer(entries[i]!) &&
            (status === "rejected" ||
              (status === "unconfirmed" && !held && !relayInput && !receipt(inputId))) && {
              retryable: true as const,
            }),
          ...(!reason && owner === principal && payload && { payload }),
          ...(request.waitInfo === 1 && {
            ...(deliver && { deliver }),
            ...(offered && held && status === "unconfirmed"
              ? { wait: "insert" as const }
              : i === 0 && status === "queued" && !paused && !reason &&
                dispatchId === "desktop" && ownership?.needsWindow && { wait: "window" as const }),
          }),
        }),
      ),
    };
    return { kind: "result", result: snapshot };
  };
  const receipt = (inputId: string) =>
    db.get<{ turnId: string | null; principal: string; rejection: string | null }>(
      "SELECT turnId, principal, rejection FROM session_inputs WHERE sessionId=? AND incarnation=? AND inputId=?",
      [...key, inputId],
    );
  // An abandoned, reserved input cannot be retried. Keep its identity and
  // uncertainty visible for late receipts without blocking unrelated work.
  // Live claims, unanswered Goal replies and unreserved claims keep their order.
  const order = () => {
    if (entries.length < 2) return false;
    const deferred = new Set(
      entries.filter(
        (e) =>
          e.held ||
          e.status === "rejected" ||
          (e.status === "unconfirmed" &&
            !e.token &&
            (e.goal
              ? staleAnswer(e)
              : receipt(e.relayInput ?? e.inputId)?.principal === e.principal)),
      ),
    );
    const first = entries.findIndex((e) => deferred.has(e));
    if (first < 0 || entries.slice(first).every((e) => deferred.has(e))) return false;
    entries.sort((a, b) => Number(deferred.has(a)) - Number(deferred.has(b)));
    return true;
  };
  const save = (changed = true) => {
    const merges = combineGuides(entries);
    saveMerges(db, key, merges);
    const reordered = order();
    if (!changed && !merges.length && !reordered) return;
    // An explicit pause can precede an enqueue. Only draining a queue
    // clears the pause that belonged to its previous contents.
    if (action.kind !== "pause" && !hasPending(entries)) paused = false;
    db.run("INSERT OR REPLACE INTO session_turn_queue VALUES (?, ?, ?, ?, ?)", [
      ...key,
      ++version,
      Number(paused),
      JSON.stringify(entries),
    ]);
  };
  // Older clients deliver several entries as the input of the first one.
  const relayed = (e: Entry) => {
    if (e.relayInput && e.relayInput !== e.inputId)
      saveMerges(db, key, [{ from: e, targetId: e.relayInput }]);
  };
  const reconcile = () => {
    let changed = false;
    for (let i = entries.length - 1; i >= 0; --i) {
      const e = entries[i]!;
      if (e.status === "rejected") continue;
      const proof = receipt(e.relayInput ?? e.inputId);
      if (proof?.principal === e.principal && (proof.turnId || proof.rejection !== null)) {
        if (proof.turnId) {
          relayed(e);
          entries.splice(i, 1);
        } else {
          e.status = "rejected";
          delete e.token;
          delete e.holder;
        }
        changed = true;
      } else if (!proof && !e.held && e.status === "queued" && staleAnswer(e)) {
        // Preserve the unsent answer for review. Never turn it into ordinary consent.
        e.status = "rejected";
        changed = true;
      } else if (e.token && (!e.holder || !ownership?.active.includes(e.holder))) {
        // The original transport cannot resolve this claim any more. This is
        // NOT proof of non-delivery. Only an explicit action can release it.
        delete e.token;
        delete e.holder;
        changed = true;
      }
    }
    return changed;
  };
  const valid = (grant: string | undefined, owner: string) =>
    !!grant && !!ownership?.access?.some((a) => a.grant === grant && a.principal === owner);
  let revoked = false;
  for (const entry of entries) {
    if (
      !entry.held &&
      entry.principal.startsWith("mobile:account:") &&
      !valid(entry.grant, entry.principal)
    ) {
      entry.held = "access_removed";
      delete entry.token;
      delete entry.holder;
      revoked = true;
    }
  }
  if (principal.startsWith("mobile:account:") && !valid(ownership?.grant, principal))
    return { kind: "denied" };
  if (revoked) save();
  if (action.kind === "read") {
    // Messages stored before the Host sent them itself: nothing else would now.
    let adopted = false;
    for (const e of entries)
      if (!e.dispatchId && !e.held && e.status === "queued" && ownership?.dispatchId &&
          e.principal === principal && e.grant === ownership.grant) {
        e.dispatchId = ownership.dispatchId;
        adopted = true;
      }
    // Also repair the order of queues saved by earlier versions.
    save(reconcile() || adopted);
    return result();
  }
  if (action.generation !== generation) return { kind: "conflict" };
  // The Host already holds it: a client that asks as well has nothing to change.
  if (action.kind === "pause" && paused) return result();
  if ("expected" in action && action.expected !== version) return { kind: "conflict" };
  const index = "id" in action ? entries.findIndex((e) => e.id === action.id) : -1;
  const current = entries[index];
  let issued: string | undefined;
  const newKeys: Entry[] = [];
  const renewed: [inputId: string, retired: string][] = [];
  const guideRunId = action.kind === "guide" ? action.expectedRunId :
    action.kind === "enqueue" ? action.guideRunId : undefined;
  if (guideRunId && (!("expected" in action) || action.expected !== version || paused ||
      entries.some(e => !e.held && e.status !== "rejected" && (e.guideRunId || e.goal))))
    return { kind: "conflict" };
  switch (action.kind) {
    case "guide": {
      // One principal, one grant and one receipt. No implicit retries,
      // permission changes, Goal answers or replays of uncertain deliveries.
      if (!entries.length || entries.some(e => e.held || e.goal ||
          e.dispatchId !== entries[0]?.dispatchId ||
          e.principal !== principal || e.grant !== ownership?.grant ||
          e.payload?.goalInput || e.payload?.goalReplyKey || e.payload?.command ||
          e.relayInput || receipt(e.inputId) ||
          (e.status !== "queued" && !(e.offered && e.token && e.status === "unconfirmed"))))
        return { kind: "conflict" };
      const merged = mergedGuide(entries);
      if (!merged || Buffer.byteLength(JSON.stringify([merged])) > 768 * 1024)
        return { kind: "invalid" };
      for (const entry of entries) entry.guideRunId = action.expectedRunId;
      break;
    }
    case "enqueue": {
      const { item } = action;
      if (entries.length >= 20 || (!item.text.trim() && !item.payload)) return { kind: "invalid" };
      if (
        receipt(item.inputId) ||
        db.get(
          "SELECT 1 FROM session_queue_keys WHERE sessionId=? AND incarnation=? AND (id=? OR inputId=?)",
          [...key, item.id, item.inputId],
        )
      )
        return { kind: "conflict" };
      const goal = action.priority === "goal";
      if (guideRunId && (goal || item.payload?.goalInput || item.payload?.goalReplyKey || item.payload?.command))
        return { kind: "invalid" };
      if (goal && entries.some((e) => !e.held && e.goal && e.status !== "rejected"))
        return { kind: "conflict" };
      const entry: Entry = {
        ...item,
        createdAt: now,
        status: "queued",
        principal,
        goal,
        dispatchId: ownership?.dispatchId,
        grant: ownership?.grant,
        ...(action.deliver && !goal && !guideRunId && { deliver: action.deliver }),
      };
      newKeys.push(entry);
      if (guideRunId) entry.guideRunId = guideRunId;
      if (goal || guideRunId) entries.unshift(entry);
      else entries.push(entry);
      // Keep the complete projection within a single bounded transport frame.
      if (Buffer.byteLength(JSON.stringify(entries)) > 768 * 1024) return { kind: "invalid" };
      break;
    }
    case "pause":
    case "resume":
      paused = action.kind === "pause";
      break;
    case "copyText":
      if (request.accessInfo !== 1 || !current || !copyable(current)) return { kind: "conflict" };
      return result(undefined, current.text);
    case "cancel":
      if (
        !current ||
        current.token ||
        (current.held && !!receipt(current.relayInput ?? current.inputId))
      )
        return { kind: "conflict" };
      entries.splice(index, 1);
      break;
    case "retry": {
      if (
        !current ||
        current.held ||
        current.principal !== principal ||
        current.token ||
        staleAnswer(current)
      )
        return { kind: "conflict" };
      if (current.status === "rejected") {
        // A rejected key is terminal. Keep it in the deduplication ledger and
        // mint fresh identities for the whole rejected relay in one write.
        const group = current.relayInput
          ? entries.filter((e) => e.principal === principal && e.relayInput === current.relayInput)
          : [current];
        if (
          group.some(
            (e) =>
              e.held ||
              e.status !== "rejected" ||
              (e.goal && entries.some((other) => other.goal && other.status !== "rejected")),
          )
        )
          return { kind: "conflict" };
        for (const e of group) {
          const retired = e.inputId;
          e.id = e.inputId = randomUUID();
          renewed.push([e.inputId, retired]);
          e.status = "queued";
          delete e.relayInput;
          delete e.guideRunId;
          delete e.offered;
          newKeys.push(e);
        }
      } else {
        if (current.status !== "unconfirmed" || current.relayInput || receipt(current.inputId))
          return { kind: "conflict" };
        current.status = "queued";
      }
      if (current.goal && index > 0) {
        entries.splice(index, 1);
        entries.unshift(current);
      }
      break;
    }
    case "move":
      if (
        !current ||
        action.to >= entries.length ||
        entries
          .slice(Math.min(index, action.to), Math.max(index, action.to) + 1)
          .some((e) => e.held || e.status !== "queued" || e.goal)
      )
        return { kind: "conflict" };
      entries.splice(index, 1);
      entries.splice(action.to, 0, current);
      break;
    case "claim":
      if (action.mode === "send" && (ownership?.hostClaim
          ? !current?.dispatchId || current.dispatchId !== ownership.dispatchId
          : current?.dispatchId)) return { kind: "conflict" };
      // What the Host sends, only the Host hands to a running turn.
      if (action.mode === "offer" && current?.dispatchId && !ownership?.hostClaim)
        return { kind: "conflict" };
      if (
        !current ||
        current.held ||
        current.grant !== ownership?.grant ||
        current.principal !== principal ||
        current.status !== "queued" ||
        paused ||
        receipt(current.inputId)
      )
        return { kind: "conflict" };
      if (current.guideRunId && (action.mode !== "send" || action.relay ||
          entries.some(e => e !== current && e.guideRunId === current.guideRunId)))
        return { kind: "busy" };
      if (action.mode === "send" && (index !== 0 || !canSend(!!current.goal)))
        return { kind: "busy" };
      // Commit the fence BEFORE an adapter or a submit transport can run.
      if (!ownership) return { kind: "denied" };
      issued = randomUUID();
      if (action.mode === "offer") current.offered = true;
      else delete current.offered;
      if (action.relay) {
        if (
          action.mode !== "send" ||
          current.goal ||
          action.relay.some((id, i) => {
            const e = entries[i + 1];
            return (
              !e ||
              e.held ||
              e.grant !== ownership?.grant ||
              e.guideRunId ||
              e.id !== id ||
              e.goal ||
              e.status !== "queued" ||
              e.principal !== principal ||
              receipt(e.inputId)
            );
          })
        )
          return { kind: "conflict" };
        for (const e of entries.slice(0, action.relay.length + 1)) {
          e.token = issued;
          e.holder = ownership.owner;
          e.relayInput = current.inputId;
          e.status = "unconfirmed";
        }
      } else {
        current.token = issued;
        current.holder = ownership.owner;
        current.status = "unconfirmed";
      }
      break;
    case "resolve":
      if (
        !current ||
        current.held ||
        current.grant !== ownership?.grant ||
        current.principal !== principal ||
        current.token !== action.token
      )
        return { kind: "conflict" };
      if (current.holder !== ownership?.owner) return { kind: "conflict" };
      const reserved = receipt(current.inputId);
      if (reserved?.principal === principal && (reserved.turnId || reserved.rejection !== null)) {
        reconcile();
        break;
      }
      if ((action.outcome === "queued" || action.outcome === "rejected") && reserved)
        return { kind: "conflict" };
      if (action.outcome === "withdrawn" && (!current.offered || reserved))
        return { kind: "conflict" };
      for (let i = entries.length - 1; i >= 0; --i) {
        const e = entries[i]!;
        if (e.token !== action.token) continue;
        if (action.outcome === "delivered" || action.outcome === "withdrawn") {
          relayed(e);
          entries.splice(i, 1);
        } else {
          e.status = action.outcome;
          delete e.token;
          delete e.holder;
          if (action.outcome === "queued") delete e.relayInput;
        }
      }
      break;
  }
  if (permit && Atomics.compareExchange(permit, 0, 0, 1) !== 0) return { kind: "denied" };
  for (const entry of newKeys)
    db.run("INSERT INTO session_queue_keys VALUES (?, ?, ?, ?)", [...key, entry.id, entry.inputId]);
  // What was combined into a rejected message is sent again with it.
  for (const [inputId, retired] of renewed)
    db.run(
      "UPDATE session_queue_merges SET targetId=? WHERE sessionId=? AND incarnation=? AND targetId=?",
      [inputId, ...key, retired],
    );
  save();
  return result(issued);
}

export type QueueDecision =
  /** A Stop reached the Session: what waits stays until someone resumes it. */
  | "hold"
  /** The private submitter handed a status update to its durable outbox. */
  | {
      notified: {
        hostId: string;
        generation: string;
        principal: string;
        inputId: string;
        status: Entry["status"];
        reason: string;
      };
    }
  /** Its sender took back a message the running turn had not read. */
  | { withdrawn: string }
  /** A run ended without reading these messages: they are waiting again. */
  | { unread: { id: string; clientMessageId?: string }[] };

// The Host's own changes. They need no client, version or claim token.
export function decideQueue(
  db: StorageDatabase, sessionId: string, incarnation: string, decision: QueueDecision,
): boolean {
  const key = [sessionId, incarnation];
  const row = db.get<Row>("SELECT paused, entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?", key);
  const entries: Entry[] = row ? JSON.parse(row.entries) : [];
  if (decision !== "hold" && "notified" in decision) {
    const { hostId, generation, principal, inputId, status, reason } = decision.notified;
    if (generation !== generationOf(hostId, sessionId, incarnation)) return false;
    const item = entries.find((entry) => entry.inputId === inputId && entry.principal === principal);
    if (!item?.payload || item.status !== status || item.payload.lastNotice === reason) return false;
    item.payload.lastNotice = reason;
    db.run(
      "UPDATE session_turn_queue SET entries=?,version=version+1 WHERE sessionId=? AND incarnation=?",
      [JSON.stringify(entries), ...key],
    );
    return true;
  }
  if (decision !== "hold" && "withdrawn" in decision) {
    const left = entries.filter(
      (e) => !(e.id === decision.withdrawn && e.offered && e.status === "unconfirmed"),
    );
    if (left.length === entries.length) return false;
    db.run(
      "UPDATE session_turn_queue SET paused=?,entries=?,version=version+1 WHERE sessionId=? AND incarnation=?",
      [Number(!!row?.paused && hasPending(left)), JSON.stringify(left), ...key],
    );
    return true;
  }
  const hold = decision === "hold" && !row?.paused && hasPending(entries);
  const returned = decision === "hold" ? [] : entries.filter(e => e.status === "unconfirmed" && e.offered &&
    decision.unread.some(i => i.id === e.id && i.clientMessageId === e.inputId) &&
    // Submitted as a turn of its own meanwhile: that receipt decides.
    !db.get("SELECT 1 FROM session_inputs WHERE sessionId=? AND incarnation=? AND inputId=?", [...key, e.inputId]));
  if (!hold && !returned.length) return false;
  for (const e of returned) {
    e.status = "queued";
    delete e.token;
    delete e.holder;
  }
  saveMerges(db, key, combineGuides(entries));
  db.run("UPDATE session_turn_queue SET paused=?,entries=?,version=version+1 WHERE sessionId=? AND incarnation=?",
    [Number(hold || !!row?.paused), JSON.stringify(entries), ...key]);
  return true;
}
// Called only inside the directory transaction after verifying the published
// head and registration. The bounded history projection survives port loss.
export function reconcileQueueInjections(
  db: StorageDatabase, history: StorageDatabase, sessionId: string, incarnation: string,
) {
  const row = db.get<Row>("SELECT entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?",
    [sessionId, incarnation]);
  if (!row) return;
  const entries: Entry[] = JSON.parse(row.entries);
  const remaining = entries.filter(entry => {
    if (!entry.offered || entry.status === "rejected") return true;
    const found = history.get(
      `SELECT 1 FROM items WHERE sessionId=? AND itemId=? AND type='userMessage'
       AND parentItemId IS NULL AND json_extract(json, '$.steer')=1
       AND json_extract(json, '$.clientMessageId')=? LIMIT 1`,
      [sessionId, entry.inputId, entry.inputId],
    );
    return !found;
  });
  if (remaining.length !== entries.length) {
    saveMerges(db, [sessionId, incarnation], combineGuides(remaining));
    db.run(`UPDATE session_turn_queue SET entries=?,version=version+1,
      paused=CASE WHEN ?=0 THEN 0 ELSE paused END WHERE sessionId=? AND incarnation=?`,
      [JSON.stringify(remaining), Number(hasPending(remaining)), sessionId, incarnation]);
  }
}

// A historical queue key cannot become a new direct input. Run inside the
// directory writer's reservation transaction so a revoked claim cannot race it.
export function permitsQueuedInput(
  db: StorageDatabase,
  key: { sessionId: string; inputId: string; operationId: string },
  incarnation: string,
  principal: string,
  grant?: string,
  dispatchToken?: string,
): boolean {
  const address = [key.sessionId, incarnation];
  if (!db.get(
    "SELECT 1 FROM session_queue_keys WHERE sessionId=? AND incarnation=? AND (inputId=? OR id=?)",
    [...address, key.inputId, key.operationId],
  )) return dispatchToken === undefined;
  const row = db.get<Row>(
    "SELECT entries FROM session_turn_queue WHERE sessionId=? AND incarnation=?",
    address,
  );
  const entries = JSON.parse(row?.entries ?? "[]") as Entry[];
  const claim = entries.find((e) => e.inputId === key.inputId);
  // A client cannot race the Host by submitting a known queue key directly.
  // Never let an old dispatch follow the Session id into a new incarnation.
  if (dispatchToken !== undefined && (!claim?.dispatchId || claim.token !== dispatchToken)) return false;
  if (claim?.dispatchId && !dispatchToken) return false;
  if (!grant && !dispatchToken && claim && !claim.dispatchId) return true; // Older clients.
  if (!claim?.token || (claim.relayInput && claim.relayInput !== key.inputId)) return false;
  return entries.every((e) =>
    e.token !== claim.token ||
    (e.status === "unconfirmed" && !e.held && e.grant === grant && e.principal === principal),
  );
}
