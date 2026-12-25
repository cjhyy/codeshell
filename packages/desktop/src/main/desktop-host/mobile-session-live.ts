import { isSessionSubscriptionMethod, sessionItemLimits } from "@cjhyy/code-shell-core/session-v2";
import {
  SessionLiveConnection,
  type LiveAnswer,
  type LiveNotice,
  type SessionLiveSource,
  type LiveBatch,
  type LiveParams,
} from "@cjhyy/code-shell-host/session-v2";
import { PrivateHostPeer, type PrivatePort } from "../../host/native-peer.js";
import { logRevocation } from "./revocation-log.js";

type Accepted = Extract<LiveAnswer, { result: unknown }>;
type Answer = Pick<Accepted, "result"> | Exclude<LiveAnswer, Accepted>;

/** One private port per authenticated viewer, never shared by device id.
 * Main confirms the WS write before Utility releases buffered notifications. */
export function bindMobileLive(
  port: PrivatePort,
  hostId: string,
  source: SessionLiveSource,
  read: (params: LiveParams, refresh: boolean) => Promise<LiveBatch>,
) {
  const pending = new Map<string, Accepted>();
  let outstanding = 0,
    closed = false;
  const client = new SessionLiveConnection({
    hostId,
    source,
    read,
    remote: true,
    current: () => !closed,
    send(notice) {
      if (outstanding >= sessionItemLimits.notificationBacklog) return false;
      outstanding++;
      peer.notify("push", notice);
      return !closed;
    },
    resync() {
      peer.notify("resync", null);
    },
  });
  const peer = new PrivateHostPeer(
    port,
    async (method, input): Promise<Answer> => {
      if (!isSessionSubscriptionMethod(method) || pending.size >= 8)
        throw Error("Invalid live request");
      const answer = await client.request(method, input);
      if ("error" in answer) return answer;
      try {
        answer.assertCurrent();
        if ("subscriptionId" in answer.result) pending.set(answer.result.subscriptionId, answer);
        else answer.delivered();
        return { result: answer.result };
      } catch {
        answer.cancel();
        logRevocation({
          source: "phone_live",
          method,
          reason: "session_changed",
          sessionId: (input as { sessionId?: unknown } | undefined)?.sessionId,
        });
        return { error: { code: -32010, message: "会话访问已失效" } };
      }
    },
    () => {
      closed = true;
      client.close();
      pending.clear();
    },
    (method, id) => {
      if (method === "ack") {
        if (outstanding) outstanding--;
        return;
      }
      if (typeof id !== "string") return;
      const answer = pending.get(id);
      pending.delete(id);
      if (method === "sent") answer?.delivered();
      else answer?.cancel();
    },
  );
  return peer;
}
export function connectMobileLive(
  port: PrivatePort,
  send: (notice: LiveNotice) => boolean,
  resync: () => void,
): Pick<SessionLiveConnection, "request" | "close"> {
  let closed = false;
  const peer = new PrivateHostPeer(
    port,
    () => {
      throw Error("Unknown operation");
    },
    () => {
      if (closed) return;
      closed = true;
      resync();
    },
    (method, notice) => {
      if (closed) return;
      if (method === "push" && send(notice as LiveNotice)) peer.notify("ack", null);
      else resync();
    },
  );
  return {
    close() {
      closed = true;
      peer.close();
    },
    async request(method, params) {
      const reply = await peer.call<Answer>(method, params);
      if ("error" in reply) return reply;
      const id = "subscriptionId" in reply.result ? reply.result.subscriptionId : undefined;
      return {
        result: reply.result,
        assertCurrent() {
          if (closed) throw Error("Connection closed");
        },
        delivered() {
          if (id) peer.notify("sent", id);
        },
        cancel() {
          if (id) peer.notify("cancel", id);
        },
      };
    },
  };
}
