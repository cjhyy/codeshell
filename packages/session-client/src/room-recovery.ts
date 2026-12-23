import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core/session-v2";

type Probe = Extract<MobileClientEvent, { type: "session-v2/rooms/check" }>;
type Reply = Extract<MobileServerEvent, { type: "session-v2/rooms/checked" }>;
type Channel = { authority: string; generation: number; enabled: boolean };
export type WriterCheck = Pick<Reply, "roomId" | "sessionId" | "writer" | "diagnostic">;

/** Read-only. No queue or submission fallback on older Hosts, timeout or reconnect. */
export class RoomRecovery {
  constructor(private readonly later: (fn: () => void, delay: number) => () => void) {}
  private pending = new Map<string, (event?: Reply) => void>();
  private serial = 0;
  private channel?: Channel;

  get authority() {
    return this.channel?.authority;
  }
  enabled(generation: number) {
    return this.channel?.generation === generation && this.channel.enabled;
  }

  connect(auth: Extract<MobileServerEvent, { type: "auth.ok" }>, generation: number) {
    this.close();
    this.channel = {
      generation,
      enabled: auth.capabilities?.roomRecovery === 1,
      authority: JSON.stringify([
        auth.host?.environmentId,
        auth.sessionReadHostId,
        auth.device?.id,
      ]),
    };
  }
  close() {
    this.channel = undefined;
    for (const settle of this.pending.values()) settle();
  }
  receive(
    event: Reply | Extract<MobileServerEvent, { type: "session-v2/rooms/error" }>,
    generation: number,
  ) {
    const settle = event.requestId && this.pending.get(event.requestId);
    if (!settle || generation !== this.channel?.generation) return false;
    settle(event.type === "session-v2/rooms/checked" ? event : undefined);
    return true;
  }

  async read(
    scope: Pick<Probe, "roomId" | "sessionId" | "input">,
    generation: number,
    send: (event: Probe, generation: number) => boolean,
    current: () => boolean,
  ) {
    if (!this.enabled(generation) || !current() || this.pending.size >= 8) return;
    const requestId = "room-check-" + generation + "-" + ++this.serial;
    const reply = await new Promise<Reply | undefined>((resolve) => {
      const settle = (event?: Reply) => {
        cancel();
        this.pending.delete(requestId);
        resolve(event);
      };
      const cancel = this.later(settle, 8000);
      this.pending.set(requestId, settle);
      if (!send({ type: "session-v2/rooms/check", requestId, ...scope }, generation)) settle();
    });
    if (
      reply &&
      current() &&
      this.enabled(generation) &&
      scope.roomId === reply.roomId &&
      scope.sessionId === reply.sessionId &&
      scope.input?.clientMessageId === reply.clientMessageId
    )
      return reply;
  }
}
