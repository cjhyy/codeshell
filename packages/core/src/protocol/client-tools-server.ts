import { randomUUID } from "node:crypto";
import type { RunToolRegistration } from "../engine/run-types.js";
import type { ToolContext } from "../tool-system/context.js";
import type { ApprovalRouteTarget } from "../tool-system/permission.js";
import { validateToolArgsStrict } from "../tool-system/validation.js";
import {
  CLIENT_TOOL_CALL,
  CLIENT_TOOL_CANCEL,
  CLIENT_TOOL_TIMEOUT_MS,
  clientToolResult,
  matchesClientToolScope,
  parseClientToolCall,
  parseClientToolDeclarations,
  type ClientToolCall,
  type ClientToolDeclaration,
  type ClientToolGrant,
  type ClientToolResult,
} from "./client-tool-contract.js";
import type { Transport } from "./transport.js";
import { createNotification, type RpcRequest, type RpcResponse } from "./types.js";

interface PendingCall {
  target: ApprovalRouteTarget;
  call: ClientToolCall;
  finish(result?: ClientToolResult, reason?: string): void;
}

export type PreparedClientTools = (route: ApprovalRouteTarget) => readonly RunToolRegistration[];

export class ServerClientTools {
  private readonly pending = new Map<string, PendingCall>();
  private closed = false;

  constructor(
    private readonly transport: Transport,
    private readonly grant: ClientToolGrant,
    private readonly owns: (route: ApprovalRouteTarget) => boolean,
  ) {
    if (
      typeof grant.label !== "string" ||
      !grant.label.trim() ||
      grant.label.length > 120 ||
      /[\x00-\x1f\x7f]/.test(grant.label) ||
      typeof grant.allowsSession !== "function"
    )
      throw new Error("Invalid client tool grant");
  }

  prepare(request: RpcRequest): PreparedClientTools {
    const runRequestId = request.id;
    const { clientTools, sessionId, injected, trigger } = request.params ?? {};
    if (
      this.closed ||
      typeof sessionId !== "string" ||
      !sessionId ||
      injected ||
      trigger ||
      !this.allows(sessionId)
    )
      throw new Error("This connection cannot register client tools for the session");
    const tools = parseClientToolDeclarations(clientTools);
    return (route) => {
      if (route.sessionId !== sessionId || !this.authorized(route))
        throw new Error("Client tool session ownership changed");
      return tools.map((tool) => ({
        definition: {
          ...tool,
          source: "builtin",
          permissionDefault: "ask",
          clientHosted: {
            label: this.grant.label,
            route,
            isAuthorized: () => this.authorized(route),
          },
        },
        execute: async (raw, ctx) => {
          const { __signal: _signal, ...args } = raw;
          try {
            const result = await this.invoke(tool, route, runRequestId, args, ctx);
            return result.isError
              ? { ok: false, error: result.content.map(({ text }) => text).join("\n") }
              : { ok: true, contentBlocks: [...result.content] };
          } catch (cause) {
            ctx?.signal?.throwIfAborted();
            return {
              ok: false,
              error: cause instanceof Error ? cause.message : "Client tool failed",
            };
          }
        },
      }));
    };
  }

  receive(response: RpcResponse): void {
    const entry = typeof response.id === "string" ? this.pending.get(response.id) : undefined;
    if (!entry || !response.result || typeof response.result !== "object") return;
    const reply = response.result as { scope?: unknown; result?: unknown };
    if (!matchesClientToolScope(reply.scope, entry.call)) return;
    if (!this.authorized(entry.target)) {
      entry.finish(undefined, "Client tool ownership changed");
      return;
    }
    if (Date.now() >= entry.call.deadline) {
      entry.finish(undefined, "Client tool deadline expired");
      return;
    }
    const result = clientToolResult(reply.result);
    entry.finish(result, result ? undefined : "Invalid client tool result");
  }

  release(routes: readonly ApprovalRouteTarget[]): void {
    for (const entry of this.pending.values()) {
      if (
        routes.some(
          (route) =>
            route.sessionId === entry.target.sessionId &&
            route.connectionId === entry.target.connectionId &&
            route.generation === entry.target.generation,
        )
      )
        entry.finish(undefined, "Client tool owner disconnected");
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of this.pending.values())
      entry.finish(undefined, "Client tool connection closed");
  }

  private authorized(route: ApprovalRouteTarget): boolean {
    return this.owns(route) && this.allows(route.sessionId);
  }

  private allows(sessionId: string): boolean {
    try {
      return !this.closed && this.grant.allowsSession(sessionId) === true;
    } catch {
      return false;
    }
  }

  private invoke(
    tool: ClientToolDeclaration,
    target: ApprovalRouteTarget,
    runRequestId: string | number,
    args: Record<string, unknown>,
    ctx?: ToolContext,
  ): Promise<ClientToolResult> {
    if (
      ctx?.sessionId !== target.sessionId ||
      !ctx.operations?.runId ||
      !ctx.toolCallId ||
      !this.authorized(target)
    )
      throw new Error("Client tool run or owner is no longer authorized");
    const signal = ctx.signal;
    signal?.throwIfAborted();
    const call = parseClientToolCall({
      clientId: target.connectionId,
      sessionId: target.sessionId,
      turnId: ctx.operations.runId,
      itemId: ctx.toolCallId,
      runRequestId,
      deadline: Date.now() + CLIENT_TOOL_TIMEOUT_MS,
      name: tool.name,
      args,
    });
    if (!call || validateToolArgsStrict(tool.name, args, tool.inputSchema))
      throw new Error("Client tool arguments do not match the permitted schema or data limits");
    if (this.pending.size >= 32) throw new Error("Too many active client tool calls");
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => finish(undefined, "Client tool cancelled");
      const finish: PendingCall["finish"] = (result, reason) => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(timer);
        if (result) resolve(result);
        else {
          reject(new Error(reason ?? "Client tool failed"));
          try {
            this.transport.send(createNotification(CLIENT_TOOL_CANCEL, { id }));
          } catch {
            // The peer may already have closed its transport.
          }
        }
      };
      const timer = setTimeout(
        () => finish(undefined, "Client tool deadline expired"),
        CLIENT_TOOL_TIMEOUT_MS,
      );
      timer.unref?.();
      this.pending.set(id, { target, call, finish });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.transport.send({
          jsonrpc: "2.0",
          id,
          method: CLIENT_TOOL_CALL,
          params: structuredClone({ ...call }),
        });
      } catch {
        finish(undefined, "Client tool connection unavailable");
      }
    });
  }
}
