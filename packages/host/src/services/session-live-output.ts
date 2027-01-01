import { CommandTails, type CommandChunk } from "./session-live-command.js";
import {
  foldEvent,
  hasFollowUps,
  sessionStatus,
  sessionSubagentControls,
  type SessionSubagentControl,
  sessionItemLimits as limits,
  summaryAgent,
  type FoldEvent,
  type SessionItem,
  type SessionTurn,
  type SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";
import type { LiveBatch, LiveParams, LiveStatus } from "./session-live-read.js";

const runtimeStatus = sessionStatus.partial();
type Delta = Extract<FoldEvent, { type: "text_delta" | "thinking_delta" | "tool_use_args_delta" }>;
type Emit = (name: SessionV3NotificationName, body: object) => void;
type Runtime = Partial<
  Pick<
    LiveStatus,
    "thread" | "backgroundWork" | "backgroundTasks" | "backgroundTerminals" | "context"
  >
>;
type Pending = {
  hash?: string;
  identity?: string;
  events: Delta[];
  bytes: number;
  lost?: boolean;
  runtime: Runtime;
};
type Listener = (immediate: boolean, command?: CommandChunk | "revoked" | "gap") => void;
type Tasks = NonNullable<Runtime["backgroundTasks"]>;

/** The journal publishes an uncommitted suffix and then a cursor covering
 * that suffix. Keep only the current suffix, never a second event history. */
export class SessionLiveSource {
  private controls = new Map<string, SessionSubagentControl[]>();
  subagents = (id: string) => this.controls.get(id);
  updateSubagents(value: unknown) {
    if (!value || typeof value !== "object") return;
    const { sessionId, subagents } = value as Record<string, unknown>;
    const id = sessionStatus.shape.sessionId.safeParse(sessionId);
    if (!id.success) return;
    const entries = sessionSubagentControls.safeParse(subagents);
    if (entries.success && entries.data.length) this.controls.set(id.data, entries.data);
    else this.controls.delete(id.data);
    this.invalidate(id.data);
  }
  private sessions = new Map<string, Pending>();
  private listeners = new Map<string, Set<Listener>>();
  // The delta cache above is bounded and may evict an idle session. A verified
  // task snapshot is not part of that cache: it lasts while its journal reports
  // a running task, and the producer does not resend an unchanged snapshot.
  private tasks = new Map<string, { identity: string; backgroundTasks: Tasks }>();
  private ensure(id: string) {
    let tail = this.sessions.get(id);
    if (!tail) {
      const kept = this.tasks.get(id);
      // Only the task state is restored. The evicted suffix stays lost until
      // the same journal publishes its next cursor.
      tail = kept
        ? {
            identity: kept.identity,
            bytes: 0,
            events: [],
            lost: true,
            runtime: { backgroundTasks: kept.backgroundTasks },
          }
        : { bytes: 0, events: [], runtime: {} };
      this.sessions.set(id, tail);
    }
    if (this.sessions.size > 32) {
      for (const key of this.sessions.keys())
        if (!this.listeners.has(key)) {
          this.sessions.delete(key);
          break;
        }
    }
    return tail;
  }
  background(value: unknown) {
    if (!value || typeof value !== "object") return;
    const { sessionId, active, ...work } = value as Record<string, unknown>;
    if (typeof sessionId !== "string" || !sessionId || typeof active !== "boolean") return;
    const parsed = sessionStatus.shape.backgroundWork.safeParse([work]);
    if (!parsed.success || !parsed.data) return;
    const entry = parsed.data[0]!;
    const { runtime } = this.ensure(sessionId);
    const pending = (runtime.backgroundWork ?? []).filter((w) => w.workId !== entry.workId);
    if (active && pending.length < limits.pendingRequests) pending.push(entry);
    runtime.backgroundWork = pending;
    this.invalidate(sessionId);
  }
  private remember(id: string, tail: Pending) {
    const backgroundTasks = tail.runtime.backgroundTasks;
    if (tail.identity && backgroundTasks?.length)
      this.tasks.set(id, { identity: tail.identity, backgroundTasks });
    else this.tasks.delete(id);
  }
  workerExited() {
    const active = [...this.controls.keys()];
    this.controls.clear();
    for (const id of active) this.invalidate(id);
    this.tasks.clear();
    for (const [id, tail] of this.sessions) {
      tail.runtime = {};
      tail.events = [];
      tail.lost = true;
      this.invalidate(id);
    }
  }
  revoke(id?: string) {
    if (id === undefined) this.controls.clear();
    else this.controls.delete(id);
    for (const [key, listeners] of this.listeners)
      if (id === undefined || key === id) listeners.forEach((wake) => wake(true, "revoked"));
    if (id === undefined) {
      this.sessions.clear();
      this.tasks.clear();
    } else {
      this.sessions.delete(id);
      this.tasks.delete(id);
    }
  }
  watch(id: string, wake: Listener) {
    let listeners = this.listeners.get(id);
    if (!listeners) this.listeners.set(id, (listeners = new Set()));
    listeners.add(wake);
    return () => {
      if (!listeners.delete(wake)) return;
      if (!listeners.size) {
        this.listeners.delete(id);
        const tail = this.sessions.get(id);
        if (tail) {
          // Tasks outlive a subscription, including retirement of the empty
          // stream on first publication. Only keep the current journal's tasks.
          const { backgroundTasks } = tail.runtime;
          tail.runtime = tail.identity && backgroundTasks?.length ? { backgroundTasks } : {};
          if (tail.events.length) {
            tail.bytes = 0;
            tail.events = [];
            tail.lost = true;
          }
        }
      }
    };
  }
  commandOutput(sessionId: string, chunk: CommandChunk) {
    this.listeners.get(sessionId)?.forEach((listener) => listener(false, chunk));
  }
  invalidate(id: string, immediate = true) {
    this.listeners.get(id)?.forEach((listener) => listener(immediate));
  }
  tail(id: string) {
    return this.sessions.get(id) ?? (this.tasks.has(id) ? this.ensure(id) : undefined);
  }
  publish(id: string, raw: unknown) {
    if (!raw || typeof raw !== "object" || !("type" in raw)) return;
    if ("outputRecovery" in raw && raw.outputRecovery === "incomplete") {
      this.gap(id);
      return;
    }
    // A malformed upstream frame must not break delivery on other channels.
    try {
      this.accept(id, raw as FoldEvent & { outputCursor?: string });
    } catch {
      this.gap(id);
    }
  }
  private gap(id: string) {
    this.sessions.delete(id);
    this.tasks.delete(id);
    this.listeners.get(id)?.forEach((wake) => wake(true, "gap"));
  }
  private accept(id: string, event: FoldEvent & { outputCursor?: string }) {
    let tail = this.ensure(id);
    if (event.outputCursor) {
      let hash: string | undefined, identity: string | undefined;
      try {
        ({ hash, identity } = JSON.parse(
          Buffer.from(event.outputCursor, "base64url").toString("utf8"),
        ));
      } catch {
        /* no speculative delivery */
      }
      const runtime = identity === tail.identity ? tail.runtime : {};
      tail = { identity, hash, events: [], bytes: 0, runtime };
      if (this.sessions.has(id)) this.sessions.set(id, tail);
      // A different or unreadable identity retires the previous journal's tasks.
      this.remember(id, tail);
    } else if (
      event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "tool_use_args_delta"
    ) {
      if (tail.identity && !tail.lost) {
        tail.bytes += Buffer.byteLength(JSON.stringify(event));
        if (tail.bytes > limits.pageBytes || tail.events.length >= limits.notificationBacklog) {
          // Drop only the speculative suffix; the next cursor resynchronizes it.
          // Runtime status belongs to the same verified journal and stays.
          tail.lost = true;
          tail.events = [];
          tail.bytes = 0;
        } else tail.events.push(event);
      }
      this.invalidate(id, false);
      return;
    }
    switch (event.type) {
      case "agent_heartbeat":
        tail.runtime.backgroundTasks = event.agentIds.map((id) => ({ id, kind: "subagent" }));
        break;
      case "runtime_thread_status":
        tail.runtime.thread = event.status;
        break;
      case "runtime_background_tasks":
        tail.runtime.backgroundTasks = event.tasks.map(({ id, kind }) => ({ id, kind }));
        break;
      case "runtime_background_terminals":
        tail.runtime.backgroundTerminals = event.terminals.map(({ processId, pid }) => ({
          processId,
          pid,
        }));
        break;
      case "usage_update":
        tail.runtime.context = liveContext(tail.runtime.context, event);
        break;
      case "context_compact": {
        // `before`/`after` estimate the messages only. Keep the fixed part of
        // the last reading (system prompt, tool schemas, framing) on top.
        const previous = tail.runtime.context?.promptTokens;
        if (event.agentId || previous === undefined) break;
        const before = reading(event.before) ?? 0,
          after = reading(event.after) ?? 0;
        if (after >= before) break;
        tail.runtime.context = {
          ...tail.runtime.context,
          promptTokens: after + Math.max(0, previous - before),
        };
        break;
      }
      case "turn_complete":
        delete tail.runtime.thread;
        break;
    }
    // Two absent identities cannot prove ownership of a task snapshot.
    if (!tail.identity) delete tail.runtime.backgroundTasks;
    if (!runtimeStatus.safeParse(tail.runtime).success) {
      this.gap(id);
      return;
    }
    this.remember(id, tail);
    this.invalidate(id);
  }
}

type Context = NonNullable<Runtime["context"]>;
const reading = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** The latest usage reading kept in memory for `session/status`. A boundary
 * heartbeat carries only cumulative totals and an estimate, and a zero or
 * missing prompt count is not a reading: neither replaces the context in use. */
export function liveContext(
  previous: Context | undefined,
  event: Extract<FoldEvent, { type: "usage_update" }>,
): Context {
  const e = event as Record<string, unknown>;
  const cumulative =
    reading(e.cumulativePromptTokens) !== undefined || reading(e.sessionPromptTokens) !== undefined;
  const single =
    reading(e.singleTurnPromptTokens) !== undefined ||
    reading(e.cacheReadTokens) !== undefined ||
    reading(e.cacheCreationTokens) !== undefined;
  const prompt = reading(e.promptTokens);
  const next: Context = { ...previous };
  if (prompt && !(cumulative && !single)) next.promptTokens = prompt;
  if (single) {
    next.cacheReadTokens = reading(e.cacheReadTokens) ?? next.cacheReadTokens;
    next.cacheCreationTokens = reading(e.cacheCreationTokens) ?? next.cacheCreationTokens;
    next.singleTurnPromptTokens = reading(e.singleTurnPromptTokens) ?? prompt;
    next.singleTurnCacheReadTokens =
      reading(e.singleTurnCacheReadTokens) ?? reading(e.cacheReadTokens) ?? 0;
    next.singleTurnCacheCreationTokens =
      reading(e.singleTurnCacheCreationTokens) ?? reading(e.cacheCreationTokens) ?? 0;
  }
  if (cumulative) {
    next.cumulativePromptTokens =
      reading(e.cumulativePromptTokens) ?? reading(e.sessionPromptTokens);
    next.cumulativeCacheReadTokens =
      reading(e.cumulativeCacheReadTokens) ?? reading(e.sessionCacheReadTokens);
    next.cumulativeCacheCreationTokens =
      reading(e.cumulativeCacheCreationTokens) ?? reading(e.sessionCacheCreationTokens);
  }
  for (const key of Object.keys(next) as (keyof Context)[])
    if (next[key] === undefined) delete next[key];
  return next;
}

/** Bound each emitted chunk in bytes while advancing the logical offset in
 * UTF-16 units. The producer may split one surrogate pair between callbacks. */
export function splitLiveText(
  text: string,
  offset: number,
  emit: (delta: string, offset: number) => void,
) {
  let bytes = 0,
    start = 0,
    index = 0;
  for (const point of text) {
    const width = Buffer.byteLength(point);
    if (bytes + width > limits.relayDeltaBytes) {
      emit(text.slice(start, index), offset + start);
      start = index;
      bytes = 0;
    }
    bytes += width;
    index += point.length;
  }
  if (index > start) emit(text.slice(start), offset + start);
}

export class LiveOutput {
  /** The page list each turn was last sent with. */
  private readonly sentSources = new Map<string, string>();
  private commands = new CommandTails();
  command(chunk: CommandChunk) {
    if (this.full(chunk.turnId)) this.commands.push(chunk);
  }
  private provisional = new Set<string>();
  private consumed = 0;
  private hash?: string;
  private previousStatus?: string;
  constructor(
    private params: LiveParams,
    private emit: Emit,
  ) {}
  private full(turnId: string) {
    return this.params.view !== "summary" || !!this.params.fullTurnIds?.includes(turnId);
  }
  private item(item: SessionItem, live: boolean, turn?: SessionTurn) {
    const { turnId, itemId, status } = item;
    if (!this.full(turnId)) {
      const {
        ordinal,
        ordinalInFrame,
        updatedOrdinal,
        source,
        parentItemId,
        startedAt,
        completedAt,
      } = item;
      const base = {
        turnId,
        itemId,
        status,
        ordinal,
        ordinalInFrame,
        updatedOrdinal,
        source,
        parentItemId,
        startedAt,
        completedAt,
      };
      switch (item.type) {
        case "userMessage":
          if (parentItemId || (turn && turn.firstUserItemId !== itemId && !hasFollowUps(turn)))
            return;
          break;
        case "agentMessage":
          // Every reply of the turn stays: later text never replaces an earlier one.
          if (parentItemId) return;
          break;
        case "notice":
          if (item.level !== "error") return;
          break;
        case "question": {
          const { args: _args, answer: _answer, ...visible } = item;
          item = visible;
          break;
        }
        case "approval":
          item = { ...item, action: { text: "" } };
          break;
        case "commandExecution":
        case "fileRead":
        case "search":
        case "webSearch":
        case "mcpToolCall":
        case "toolCall":
          item = { ...base, type: item.type };
          break;
        case "fileChange":
          item = { ...base, type: item.type, scope: item.scope };
          break;
        case "reasoning":
          item = { ...base, type: item.type, text: { text: "" } };
          break;
        case "subAgent":
          item = summaryAgent(item);
          break;
        case "todoList":
          item = { ...base, type: item.type, tasks: [] };
          break;
        default:
          return;
      }
    } else if (live && item.type === "fileChange" && item.scope === "turn") {
      for (const { path, diff } of item.files ?? [])
        if (diff)
          this.emit("session-v2/item/fileChange/patchUpdated", { turnId, itemId, path, diff });
    }
    const provisional = this.provisional.delete(JSON.stringify([turnId, itemId]));
    const done = status !== "inProgress" && status !== "waiting";
    this.emit(
      done
        ? "session-v2/item/completed"
        : !provisional && item.ordinal > this.params.since
          ? "session-v2/item/started"
          : "session-v2/item/updated",
      { item },
    );
  }
  private turn(turn: SessionTurn) {
    // A turn changes with every step, its pages rarely: they go out when they
    // did, and a reader keeps the ones it has.
    const { sources, ...rest } = turn;
    const pages = sources && JSON.stringify(sources);
    const known = pages !== undefined && this.sentSources.get(turn.turnId) === pages;
    if (pages !== undefined) this.sentSources.set(turn.turnId, pages);
    this.emit(
      turn.status === "inProgress" ? "session-v2/turn/started" : "session-v2/turn/completed",
      { turn: known ? rest : turn },
    );
  }
  apply(batch: LiveBatch, tail: Pending | undefined, initial: boolean, releaseDeltas: boolean) {
    // A changes response separates the three kinds. Restore frame order before
    // committing its numeric watermark. No cursor or partial frame is a barrier.
    const turns = new Map(batch.turns.map((turn) => [turn.turnId, turn]));
    const rows = [
      ...batch.turns.map((t) => ({ ordinal: t.updatedOrdinal, kind: 0, emit: () => this.turn(t) })),
      ...batch.items.map((i) => ({
        ordinal: i.updatedOrdinal,
        kind: 1,
        emit: () => this.item(i, !initial, turns.get(i.turnId)),
      })),
      ...batch.removed.map(({ turnId, itemId, removedOrdinal }) => ({
        ordinal: removedOrdinal,
        kind: 2,
        emit: () =>
          this.emit("session-v2/item/removed", { turnId, itemIds: [itemId], removedOrdinal }),
      })),
    ];
    for (const row of rows.sort((a, b) => a.ordinal - b.ordinal || a.kind - b.kind)) row.emit();
    if (batch.status) {
      const status = { ...batch.status, ...(tail?.identity === batch.identity && tail?.runtime) };
      const key = JSON.stringify(status);
      if (key !== this.previousStatus) this.emit("session-v2/session/status", { status });
      this.previousStatus = key;
    }
    if (initial || batch.watermark > this.params.since)
      this.emit("session-v2/synchronized", { watermark: batch.watermark });
    this.params.since = batch.watermark;
    if (!releaseDeltas) return;
    this.commands.drain(batch.state, ({ turnId, itemId, text, offset, suppressed, bytes }) => {
      const method = "session-v2/item/commandExecution/outputDelta";
      splitLiveText(text, offset, (delta, offset) =>
        this.emit(method, { turnId, itemId, offset, delta }),
      );
      if (suppressed)
        this.emit(method, {
          turnId,
          itemId,
          offset: offset + text.length,
          delta: "",
          suppressedBytes: bytes,
        });
    });
    if (
      !batch.state ||
      !batch.hash ||
      !batch.identity ||
      !tail ||
      tail.hash !== batch.hash ||
      tail.identity !== batch.identity ||
      tail.lost
    )
      return;
    if (this.hash !== batch.hash) {
      this.consumed = 0;
      this.hash = batch.hash;
      this.provisional.clear();
    }
    this.speculative(batch, tail);
  }
  private speculative(batch: LiveBatch, tail: Pending) {
    let open:
      | {
          key: string;
          turnId: string;
          itemId: string;
          offset: number;
          text: string;
          thinking: boolean;
        }
      | undefined;
    const flush = () => {
      if (!open) return;
      const { turnId, itemId, text, offset, thinking } = open;
      splitLiveText(text, offset, (delta, offset) =>
        this.emit(
          thinking ? "session-v2/item/reasoning/delta" : "session-v2/item/agentMessage/delta",
          { turnId, itemId, offset, delta },
        ),
      );
      open = undefined;
    };
    // Apply the bounded pending suffix to a fresh private checkpoint. Already
    // delivered events advance fold offsets but are never sent a second time.
    let end = tail.events.length;
    const last = tail.events.at(-1);
    if (last && last.type !== "tool_use_args_delta") {
      const high = last.text.charCodeAt(last.text.length - 1);
      if (high >= 0xd800 && high <= 0xdbff) end--;
    }
    for (let i = 0; i < end; i++) {
      const event = tail.events[i]!;
      const ops = foldEvent(batch.state!, { event, ordinal: batch.watermark });
      if (i < this.consumed) continue;
      for (const op of ops) {
        if (op.op === "appendItem") {
          const { turnId, itemId, offset, delta } = op;
          const thinking = event.type === "thinking_delta";
          if (!this.full(turnId) && (thinking || event.agentId)) continue;
          const key = JSON.stringify([
            turnId,
            itemId,
            event.type,
            event.runId,
            event.agentId,
            event.clientMessageId,
            event.itemSource,
          ]);
          if (open && open.key === key && open.offset + open.text.length === offset)
            open.text += delta;
          else {
            flush();
            open = { key, turnId, itemId, offset, text: delta, thinking };
          }
        } else if (op.op === "upsertItem") {
          flush();
          if (
            this.full(op.item.turnId) ||
            (!op.item.parentItemId && op.item.type === "agentMessage")
          ) {
            this.provisional.add(JSON.stringify([op.item.turnId, op.item.itemId]));
            this.emit("session-v2/item/started", { item: op.item });
          }
        } else if (op.op === "patchItem" && op.fields.args && this.full(op.turnId)) {
          flush();
          this.emit("session-v2/item/toolCall/argsDelta", {
            turnId: op.turnId,
            itemId: op.itemId,
            args: op.fields.args,
            offset: 0,
          });
        }
      }
    }
    flush();
    this.consumed = end;
  }
}
