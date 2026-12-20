import { parseWorkerLine, type ParsedWorkerLine } from "./worker-line.js";
import type { QuickChatForkRequest, QuickChatRunRequest } from "./agent-bridge-fallback.js";

export interface QuickChatForkLifecycle {
  begin(request: QuickChatForkRequest): boolean;
  settle(request: QuickChatForkRequest & { succeeded: boolean }): Promise<void> | void;
  isClaimActive?(request: QuickChatRunRequest): boolean;
  /** The fork succeeded: register its creation proof with the Host (hidden). */
  created?(request: QuickChatForkRequest): Promise<void> | void;
}

export interface QuickChatForkResponseTarget {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: string): void;
}

interface PendingQuickChatFork {
  request: QuickChatForkRequest;
  target: QuickChatForkResponseTarget;
}

export interface QuickChatForkStart {
  wireId: string;
  line: string;
}

export type QuickChatForkSucceeded = (
  request: QuickChatForkRequest,
  result: { sessionId?: unknown; workspace?: { root?: unknown } },
) => Promise<void> | void;

let nextQuickChatForkWireId = 1;

/**
 * Gives quick-chat fork RPCs a process-global worker id and routes their reply
 * back to the originating webContents. Renderer-local JSON-RPC ids are only
 * restored at that boundary, so two preload contexts can both use id=1 safely.
 */
export class QuickChatForkRouter {
  private readonly pending = new Map<string, PendingQuickChatFork>();

  constructor(
    private readonly lifecycle: QuickChatForkLifecycle,
    private readonly onSucceeded?: QuickChatForkSucceeded,
  ) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  start(
    request: QuickChatForkRequest,
    target: QuickChatForkResponseTarget,
    originalLine: string,
  ): QuickChatForkStart | null {
    if (!this.lifecycle.begin(request)) {
      this.sendToTarget(
        target,
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.requestId,
          error: { code: -32602, message: "quick-chat claim is no longer active" },
        }),
      );
      return null;
    }

    const wireId = `quick-chat-fork:${target.id}:${nextQuickChatForkWireId++}`;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(originalLine) as Record<string, unknown>;
    } catch {
      void this.lifecycle.settle({ ...request, succeeded: false });
      return null;
    }
    this.pending.set(wireId, { request, target });
    return { wireId, line: JSON.stringify({ ...parsed, id: wireId }) };
  }

  /** Returns null when the line is not a tracked quick-chat fork response. */
  routeWorkerResponse(
    line: string,
    parsedLine: ParsedWorkerLine = parseWorkerLine(line),
  ): Promise<void> | null {
    const response = parsedLine.message as Record<string, unknown> & {
      id?: unknown;
      result?: { sessionId?: unknown };
      error?: unknown;
    };
    if (response === undefined) return null;
    if (response.id === undefined) return null;
    const wireId = String(response.id);
    const pending = this.pending.get(wireId);
    if (!pending) return null;
    this.pending.delete(wireId);

    const { request, target } = pending;
    const succeeded = !response.error && response.result?.sessionId === request.sessionId;
    const reply = () =>
      this.sendToTarget(target, JSON.stringify({ ...response, id: request.requestId }));
    // Main registers a successful fork before the window sees it, so the chat
    // it opens next is already readable through the Host. A failed
    // registration only costs that view; the lifecycle reports it.
    const created = succeeded ? this.lifecycle.created?.(request) : undefined;
    if (!created) reply();
    return Promise.resolve(created)
      .catch(() => undefined)
      .then(() => {
        if (created) reply();
        return succeeded ? this.onSucceeded?.(request, response.result ?? {}) : undefined;
      })
      .then(() => this.lifecycle.settle({ ...request, succeeded }));
  }

  async fail(wireId: string): Promise<void> {
    const pending = this.pending.get(wireId);
    if (!pending) return;
    this.pending.delete(wireId);
    await this.lifecycle.settle({ ...pending.request, succeeded: false });
  }

  async failAll(): Promise<void> {
    const wireIds = [...this.pending.keys()];
    await Promise.all(wireIds.map((wireId) => this.fail(wireId)));
  }

  private sendToTarget(target: QuickChatForkResponseTarget, line: string): void {
    if (!target.isDestroyed()) target.send("agent:msg", line);
  }
}
