// A minimal Session v3 Hub for controller tests. Every reply is parsed with
// the protocol schema, so a fixture can never hand the client a shape the real
// Hub would not send. Tests answer anything else (run status, approvals...)
// themselves and may override any method before falling back to `respond`.
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
  sessionV3,
  type SessionDirectoryEntry,
  type SessionInputReceipt,
  type SessionItem,
  type SessionTurn,
} from "@cjhyy/code-shell-core/session-v2";

type Params = Record<string, unknown>;
export type HubV3Request = { id: number | string; method: string; params: Params };

const encoder = new TextEncoder();
/** The Hub's 64 KiB inline preview of a large field; `items/read` returns the rest. */
const previewBytes = 64 * 1024;
function largeText(full: string) {
  const bytes = encoder.encode(full);
  if (bytes.length <= previewBytes) return { text: full };
  let end = previewBytes;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  const text = new TextDecoder().decode(bytes.subarray(0, end));
  return { text, truncated: true, totalLength: bytes.length, utf16Length: full.length };
}

const stats = { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 };

export interface HubV3Message {
  clientMessageId?: string;
  user?: string;
  answer?: string;
}

export class HubV3Fixture {
  readonly hostId: string;
  readonly projectId: string;
  live = false;
  constructor(hostId = "fixture-hub-host", projectId = "fixture-hub-project") {
    this.hostId = hostId;
    this.projectId = projectId;
  }
  readonly rows = new Map<string, SessionDirectoryEntry>();
  readonly turns = new Map<string, SessionTurn[]>();
  readonly receipts = new Map<string, SessionInputReceipt>();
  /** Full answer texts by item, for range reads. */
  private readonly full = new Map<string, string>();
  readonly submitted: Params[] = [];
  /** How a submitted input is answered; `published` also shows it as an item. */
  accept: "accepted" | "unknown" | "rejected" = "accepted";
  publishOnAccept = true;
  private ordinal = 1;
  private directoryVersion = 1;

  /** A registered Session whose turns hold the given messages, oldest first. */
  session(
    sessionId: string,
    messages: HubV3Message[] = [],
    row: Partial<SessionDirectoryEntry> = {},
  ) {
    this.rows.set(sessionId, {
      hostId: this.hostId,
      projectId: this.projectId,
      sessionId,
      kind: "work",
      source: { runtime: "native", origin: "hub" },
      title: sessionId,
      titleSource: "custom",
      createdAt: 1,
      lastActivityAt: this.ordinal,
      runState: "idle",
      settings: {},
      effective: {},
      pendingQuestions: 0,
      pendingApprovals: 0,
      ...row,
    } as SessionDirectoryEntry);
    this.turns.set(sessionId, []);
    for (const message of messages) this.publish(sessionId, message);
    this.directoryVersion++;
    return this;
  }

  /** Append one completed turn with a user line and/or an answer. */
  publish(sessionId: string, { clientMessageId, user, answer }: HubV3Message) {
    const turns = this.turns.get(sessionId) ?? [];
    const turnId = `turn-${turns.length + 1}`;
    const base = (itemId: string) => ({
      turnId,
      itemId,
      source: { channel: "native" as const },
      ordinal: ++this.ordinal,
      ordinalInFrame: 0,
      updatedOrdinal: this.ordinal,
      status: "completed" as const,
    });
    const items: SessionItem[] = [];
    if (user !== undefined)
      items.push({
        ...base(clientMessageId ?? `${turnId}-user`),
        type: "userMessage",
        text: { text: user },
        ...(clientMessageId && { clientMessageId }),
      } as SessionItem);
    if (answer !== undefined) {
      const itemId = `${turnId}-answer`;
      this.full.set(`${sessionId}/${itemId}`, answer);
      items.push({ ...base(itemId), type: "agentMessage", text: largeText(answer) } as SessionItem);
    }
    turns.push({
      turnId,
      ordinal: items[0]?.ordinal ?? ++this.ordinal,
      updatedOrdinal: this.ordinal,
      status: "completed",
      stats,
      itemsView: "full",
      items,
    } as SessionTurn);
    this.turns.set(sessionId, turns);
  }

  runState(sessionId: string, completed: boolean) {
    const turn = this.turns.get(sessionId)?.at(-1);
    const status = completed ? "completed" : "inProgress";
    if (!turn || turn.status === status) return;
    turn.status = status;
    turn.updatedOrdinal = ++this.ordinal;
    for (const item of turn.items ?? [])
      if (item.type === "agentMessage") {
        item.status = status;
        item.updatedOrdinal = this.ordinal;
      }
  }

  /** Every v3 request this Hub saw, in order. */
  readonly requests: HubV3Request[] = [];
  /** Requests the test answers later with `release`; they are not answered now. */
  hold?: (request: HubV3Request) => boolean;
  readonly held: HubV3Request[] = [];

  /** The reply to a held request, computed from the Hub's state at release. */
  release(request: HubV3Request): unknown {
    this.held.splice(this.held.indexOf(request), 1);
    return this.answer(request);
  }

  /** Newest turns older than `before`, newest first, as the Hub pages them. */
  private page(sessionId: string, before: number, limit: number) {
    const older = (this.turns.get(sessionId) ?? []).filter((t) => t.ordinal < before).reverse();
    const data = older.slice(0, limit);
    const last = data.at(-1);
    return {
      data,
      ...(older.length > limit && last && { nextCursor: `before:${last.ordinal}` }),
    };
  }

  /** The schema-checked reply for a v3 method, or undefined for anything else. */
  respond(request: HubV3Request): unknown {
    if (!(request.method in sessionV3) && request.method !== "initialize") return;
    this.requests.push(request);
    if (this.hold?.(request)) {
      this.held.push(request);
      return;
    }
    return this.answer(request);
  }

  /** The reply this Hub gives now, without recording or holding the request. */
  answer({ id, method, params }: HubV3Request): unknown {
    const result = this.result(method, params);
    if (result === undefined) return;
    if ("error" in (result as object)) return { id, ...(result as object) };
    const table = sessionV3 as unknown as Record<
      string,
      { result: { parse(v: unknown): unknown } }
    >;
    const value = method === "initialize" ? result : table[method]!.result.parse(result);
    return { id, result: value };
  }

  private result(method: string, params: Params): unknown {
    const sessionId = params.sessionId as string;
    switch (method) {
      case "initialize":
        return sessionHostInitialize(
          3,
          this.hostId,
          { inputReceipts: true, ordinaryInput: true },
          sessionHistoryReadMethods,
          { push: true },
          this.live,
        );
      case "session-v2/projects/list":
        return { hostId: this.hostId, projects: [{ projectId: this.projectId, name: "Fixture" }] };
      case "session-v2/sessions/list":
        return {
          hostId: this.hostId,
          projectId: this.projectId,
          directoryVersion: this.directoryVersion,
          sessions: [...this.rows.values()]
            .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
            .slice(0, 64),
        };
      case "session-v2/sessions/subscribeDirectory":
        return {
          subscriptionId: "directory",
          epoch: "fixture",
          directoryVersion: this.directoryVersion,
        };
      case "session-v2/sessions/subscribe":
        return { subscriptionId: `s-${sessionId}`, epoch: "fixture", watermark: this.ordinal };
      case "session-v2/sessions/unsubscribe":
      case "session-v2/sessions/unsubscribeDirectory":
        return {};
      case "session-v2/sessions/open": {
        const row = this.rows.get(sessionId);
        if (!row) return { error: { code: -32010, message: "Session access revoked" } };
        const limit = (params.initialTurnsPage as { limit?: number } | undefined)?.limit ?? 10;
        const page = this.page(sessionId, Infinity, limit);
        return {
          session: row,
          incarnation: `inc-${sessionId}`,
          watermark: this.ordinal,
          pending: { questions: [], approvals: [] },
          turns: page.data,
          ...(page.nextCursor && { backwardsCursor: page.nextCursor }),
        };
      }
      case "session-v2/turns/list": {
        const before = Number(String(params.cursor ?? "before:Infinity").slice("before:".length));
        return this.page(sessionId, before, (params.limit as number | undefined) ?? 10);
      }
      case "session-v2/sessions/changes": {
        const since = Number(params.since);
        const turns = (this.turns.get(sessionId) ?? []).filter((t) => t.updatedOrdinal > since);
        return {
          reset: false,
          turns: turns.map(({ items: _items, itemsView: _view, ...turn }) => turn),
          items: turns.flatMap((t) => (t.items ?? []).filter((i) => i.updatedOrdinal > since)),
          removed: [],
          next: this.ordinal,
          more: false,
        };
      }
      case "session-v2/sessions/queue": {
        const { action } = sessionV3[method].params.parse(params);
        if (action.kind !== "read") return;
        if (params.hostId !== this.hostId || !this.rows.has(sessionId))
          return { error: { code: -32010, message: "Session access revoked" } };
        return { hostId: this.hostId, sessionId, generation: "fixture", version: 0, paused: false, items: [] };
      }
      case "session-v2/sessions/submitInput": {
        this.submitted.push(params);
        const { channel: _channel, input, ...key } = params as Params & { input: { task: string } };
        const status = this.accept;
        const turnId = `turn-${(this.turns.get(sessionId)?.length ?? 0) + 1}`;
        const receipt = {
          ...key,
          status,
          ...(status === "accepted" && { turnId }),
          ...(status === "rejected" && { message: "rejected by the fixture Hub" }),
        };
        this.receipts.set(key.inputId as string, receipt as SessionInputReceipt);
        if (status === "accepted") {
          if (!this.rows.has(sessionId)) this.session(sessionId);
          if (this.publishOnAccept)
            this.publish(sessionId, { clientMessageId: key.inputId as string, user: input.task });
        }
        return { receipt };
      }
      case "session-v2/items/read": {
        const turn = (this.turns.get(sessionId) ?? []).find((t) => t.turnId === params.turnId);
        const ids = params.itemIds as string[];
        const data = ids.flatMap((id) => turn?.items?.filter((i) => i.itemId === id) ?? []);
        const missing = ids.filter((id) => !data.some((i) => i.itemId === id));
        const range = params.range as { field: string; offset: number; length: number } | undefined;
        const full = range && this.full.get(`${sessionId}/${ids[0]}`);
        if (!range) return { data, missing };
        if (full === undefined) return { data, missing, range: { status: "missing" } };
        const bytes = encoder.encode(full);
        // Cut at a character boundary at or before the requested end.
        let end = Math.min(bytes.length, range.offset + range.length);
        while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
        const text = new TextDecoder().decode(bytes.subarray(range.offset, end));
        return {
          data,
          missing,
          range: {
            status: "ok",
            field: range.field,
            offset: range.offset,
            text,
            totalLength: bytes.length,
            end: end === bytes.length,
          },
        };
      }
      case "session-v2/sessions/getInputReceipt": {
        const known = this.receipts.get(params.inputId as string);
        return known ?? { ...params, status: "unknown" };
      }
    }
  }
}
