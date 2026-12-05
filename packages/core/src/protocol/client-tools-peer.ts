import {
  CLIENT_TOOL_CALL,
  CLIENT_TOOL_CANCEL,
  CLIENT_TOOL_TIMEOUT_MS,
  CLIENT_TOOLS_CLOSED,
  clientToolResult,
  clientToolScope,
  parseClientToolCall,
  type ClientToolCall,
  type ClientToolHandler,
  type ClientToolResult,
} from "./client-tool-contract.js";
import type { Transport } from "./transport.js";
import {
  createNotification,
  createResponse,
  isNotification,
  isRequest,
  type RpcMessage,
} from "./types.js";

interface ActiveCall {
  runRequestId: string | number;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

const failedResult: ClientToolResult = {
  content: [{ type: "text", text: "Client tool did not return an allowed result" }],
  isError: true,
};

export class ClientToolPeer {
  private readonly active = new Map<string, ActiveCall>();
  private readonly seen = new Map<string | number, Set<string>>();
  private closed = false;

  constructor(
    private readonly transport: Transport,
    private readonly handle: ClientToolHandler,
    private readonly belongsToRun: (call: ClientToolCall) => boolean,
  ) {}

  receive(message: RpcMessage): boolean {
    if (isNotification(message) && message.method === CLIENT_TOOL_CANCEL) {
      const id = message.params?.id;
      if (typeof id === "string") this.cancel(id);
      return true;
    }
    if (!isRequest(message) || message.method !== CLIENT_TOOL_CALL) return false;
    if (this.closed || typeof message.id !== "string" || this.active.size >= 32) return true;
    const id = message.id;
    const call = parseClientToolCall(message.params);
    const now = Date.now();
    if (!call || !this.belongsToRun(call) || this.active.has(id) || call.deadline <= now)
      return true;
    const seen = this.seen.get(call.runRequestId) ?? new Set<string>();
    const key = JSON.stringify([call.turnId, call.itemId]);
    if (seen.has(key) || seen.size >= 256) return true;
    seen.add(key);
    this.seen.set(call.runRequestId, seen);
    const controller = new AbortController();
    const timer = setTimeout(
      () => this.cancel(id),
      Math.min(CLIENT_TOOL_TIMEOUT_MS, call.deadline - now),
    );
    timer.unref?.();
    this.active.set(id, { runRequestId: call.runRequestId, controller, timer });
    const scope = clientToolScope(call);

    void (async () => {
      let result: ClientToolResult | undefined;
      try {
        result = clientToolResult(await this.handle(structuredClone(call), controller.signal));
      } catch {
        // Host exceptions may contain credentials or private output.
      }
      if (this.active.get(id)?.controller !== controller) return;
      this.active.delete(id);
      clearTimeout(timer);
      if (controller.signal.aborted || !this.belongsToRun(call) || Date.now() >= call.deadline)
        return;
      try {
        this.transport.send(createResponse(id, { scope, result: result ?? failedResult }));
      } catch {
        // The owning connection may have closed while the handler awaited.
      }
    })();
    return true;
  }

  endRun(runRequestId: string | number): void {
    this.seen.delete(runRequestId);
    for (const [id, entry] of this.active) {
      if (entry.runRequestId === runRequestId) this.cancel(id);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.active.keys()) this.cancel(id);
    this.seen.clear();
    try {
      this.transport.send(createNotification(CLIENT_TOOLS_CLOSED));
    } catch {
      // The transport may have already disconnected.
    }
  }

  private cancel(id: string): void {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    clearTimeout(entry.timer);
    entry.controller.abort();
  }
}
