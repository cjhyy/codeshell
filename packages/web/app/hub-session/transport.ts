import {
  sessionV3,
  sessionV3Notifications,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { Notice, Receiver, SessionTransport } from "../../src/session/client.js";
import { ProtocolRequestError, type ProtocolClient } from "../protocol.js";

/** A Host reply with its numeric JSON-RPC code, or a malformed one (-32603). */
export class HubSessionError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly delivery?: "not_sent",
  ) {
    super(message);
  }
}

/**
 * One Hub WebSocket connection, identified by the ProtocolClient generation it
 * was opened on, as a SessionTransport. Requests after that connection ended
 * fail as unsent; replies and notifications are validated against the public
 * v3 schema before the shared client sees them. Nothing is retried.
 */
export class HubSessionTransport implements SessionTransport {
  constructor(
    private protocol: ProtocolClient,
    readonly generation: number,
  ) {}

  get current() {
    return this.protocol.connectionGeneration === this.generation;
  }

  async request<M extends SessionV3Method>(
    method: M,
    params: SessionV3Params<M>,
  ): Promise<SessionV3Result<M>> {
    if (!this.current) throw new ProtocolRequestError("connection changed", "not-sent");
    const input = sessionV3[method].params.safeParse(params);
    if (!input.success) throw new HubSessionError("Invalid session request", -32602);
    let result: unknown;
    try {
      result = await this.protocol.request<unknown>(method, input.data as Record<string, unknown>);
    } catch (cause) {
      if (cause instanceof ProtocolRequestError && cause.kind === "response")
        throw new HubSessionError(cause.message, cause.code ?? -32603, cause.delivery);
      throw cause;
    }
    if (!this.current) throw new ProtocolRequestError("connection changed", "transport");
    // An older Hub answers the hello with its own version: an upgrade, not a fault.
    const version = (result as { sessionVersion?: unknown } | null)?.sessionVersion;
    if (method === "initialize" && typeof version === "number" && version !== 3 && version !== 4)
      throw new HubSessionError("Session v3 required", -32020);
    const parsed = sessionV3[method].result.safeParse(result);
    if (!parsed.success) throw new HubSessionError("Invalid session reply", -32603);
    return parsed.data as SessionV3Result<M>;
  }

  listen(receiver: Receiver) {
    const offNotice = this.protocol.onNotification((method, params) => {
      if (!this.current) return;
      if (method === "host/streamResync") {
        const ids = params.sessionIds;
        if (Array.isArray(ids) && ids.every((id) => typeof id === "string"))
          receiver.notice({ method, params: { sessionIds: [...ids] } });
        return;
      }
      if (method === "session-v2/accessRevoked") {
        const sessionId = params.sessionId;
        if (sessionId === undefined || typeof sessionId === "string")
          receiver.notice({ method, params: sessionId === undefined ? {} : { sessionId } });
        return;
      }
      if (!Object.hasOwn(sessionV3Notifications, method)) return;
      const parsed =
        sessionV3Notifications[method as keyof typeof sessionV3Notifications].safeParse(params);
      if (parsed.success) receiver.notice({ method, params: parsed.data } as Notice);
    });
    const offState = this.protocol.onStateChange((state) => {
      if (state !== "open") receiver.disconnected();
    });
    return () => {
      offNotice();
      offState();
    };
  }
}

/** Whether a Host reply refused this browser's access (not a transport failure). */
/** The Hub refused the Session: its reply, or the shared client's memory of it. */
export function hubAccessRefused(error: unknown) {
  return error instanceof Error && (error as { code?: unknown }).code === -32010;
}

/** Whether the Hub registered nothing, so the input may be sent again safely.
 * A Hub that only failed (-32000), or a reply that cannot be read (-32603), proves
 * nothing: the receipt decides. */
export function hubNotSent(error: unknown) {
  if (error instanceof HubSessionError)
    return error.delivery === "not_sent" || (error.code !== -32000 && error.code !== -32603);
  return error instanceof ProtocolRequestError && error.kind === "not-sent";
}
