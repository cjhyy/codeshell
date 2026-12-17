import {
  isSessionSubscriptionMethod,
  sessionV3,
  type SessionNegotiation,
  type SessionSubscriptionMethod,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  DirectoryNotice,
  LiveNotice,
  SessionLiveConnection,
} from "@cjhyy/code-shell-host/session-v2";
import { SessionNoticeFlow } from "../session-notice-flow.js";

type Identity = { deviceId: string; viewerId: string; hostId: string };
export type MobileLiveAdapter = (
  peer: Identity,
  send: (notice: LiveNotice) => boolean,
  resync: () => void,
) => Pick<SessionLiveConnection, "request" | "close">;

/** Physical routing is an independent upper bound on the Host's offer. */
export function mobileOffer(value: unknown, directory: boolean, live: boolean) {
  const parsed = sessionV3.initialize.result.safeParse(value);
  if (!parsed.success || !parsed.data.capabilities.push) return value;
  const capabilities = parsed.data.capabilities;
  capabilities.methods = capabilities.methods.filter((m) =>
    isSessionSubscriptionMethod(m)
      ? live
      : (m !== "session-v2/sessions/subscribeDirectory" &&
          m !== "session-v2/sessions/unsubscribeDirectory") ||
        directory,
  );
  capabilities.push = capabilities.methods.some(
    (m) => isSessionSubscriptionMethod(m) || m === "session-v2/sessions/subscribeDirectory",
  );
  return parsed.data;
}

export class MobileSessionStream {
  private readonly watched = new Map<string, { id: string; n: number }>();
  private generation = 0;
  private readonly pending = new Set<{ sessionId: string }>();
  private peer?: ReturnType<MobileLiveAdapter>;
  private flow: SessionNoticeFlow;
  constructor(
    private opts: {
      session: SessionNegotiation;
      identity: Identity;
      open?: MobileLiveAdapter;
      current(): boolean;
      retireDirectory(): void;
      write(line: string, drained: () => void): boolean;
      backlogged(): boolean;
    },
  ) {
    this.flow = new SessionNoticeFlow({
      ...opts,
      mobile: true,
      retire: () => {
        this.retire();
        opts.retireDirectory();
      },
    });
  }
  send(notice: DirectoryNotice) {
    return this.flow.send(notice);
  }
  private retire() {
    this.generation++;
    this.watched.clear();
    this.pending.clear();
    this.peer?.close();
    this.peer = undefined;
  }
  close() {
    this.flow.close();
    this.retire();
  }
  hidesLegacy(payload: string) {
    if (!this.watched.size && !this.pending.size) return false;
    try {
      const frame = JSON.parse(payload);
      const sessionId =
        frame?.type === "session.stream" || frame?.type === "session.snapshot"
          ? frame.sessionId
          : frame?.method === "agent/streamEvent" && frame.id === undefined
            ? frame.params?.sessionId
            : undefined;
      return (
        typeof sessionId === "string" &&
        (this.watched.has(sessionId) || [...this.pending].some((p) => p.sessionId === sessionId))
      );
    } catch {
      return false;
    }
  }
  private push(notice: LiveNotice) {
    const { subscriptionId, sessionId, n } = notice.params;
    const watch = [...this.watched].find(([, w]) => w.id === subscriptionId);
    if (
      !watch ||
      n !== watch[1].n + 1 ||
      (sessionId !== undefined && sessionId !== watch[0]) ||
      (notice.method === "session-v2/session/status" &&
        (notice.params.status as { sessionId?: string })?.sessionId !== watch[0])
    ) {
      this.flow.resync();
      return false;
    }
    watch[1].n++;
    if (notice.method === "session-v2/session/unsubscribed") this.watched.delete(watch[0]);
    return this.flow.send(notice);
  }
  async handle(
    method: SessionSubscriptionMethod,
    params: unknown,
    reply: (
      answer: { result: unknown } | { error: { code: number; message: string } },
    ) => boolean | undefined,
  ) {
    const { session, current, identity, open } = this.opts;
    const grant = session.readGrant(method);
    if (!open || !grant || !current())
      return reply({ error: { code: -32601, message: "Session push unavailable" } });
    const input = sessionV3[method].params.safeParse(params);
    if (!input.success)
      return reply({ error: { code: -32602, message: "Invalid subscription parameters" } });
    const address = input.data;
    const generation = this.generation;
    const peer = (this.peer ??= open(
      identity,
      (notice) => this.generation === generation && this.push(notice),
      () => {
        if (this.generation === generation) this.flow.resync();
      },
    ));
    if ("sessionId" in address) this.pending.add(address);
    let answer: Awaited<ReturnType<typeof peer.request>> | undefined;
    try {
      answer = await peer.request(method, address);
      if (
        this.generation !== generation ||
        this.peer !== peer ||
        !current() ||
        session.readGrant(method) !== grant
      ) {
        if ("result" in answer) answer.cancel();
        return reply({ error: { code: -32010, message: "Session access expired" } });
      }
      if ("error" in answer) return reply(answer);
      answer.assertCurrent();
      if (session.acceptsResult(method, answer.result, grant) && reply({ result: answer.result })) {
        if ("sessionId" in address && "subscriptionId" in answer.result) {
          this.watched.set(address.sessionId, { id: answer.result.subscriptionId, n: 0 });
        } else if ("subscriptionId" in address) {
          for (const [id, sub] of this.watched)
            if (sub.id === address.subscriptionId) this.watched.delete(id);
        }
        answer.delivered();
      } else answer.cancel();
    } catch (error) {
      if (answer && "result" in answer) answer.cancel();
      throw error;
    } finally {
      if ("sessionId" in address) this.pending.delete(address);
    }
  }
}
