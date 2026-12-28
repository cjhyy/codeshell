import { GatewayReader, gatewayFrames } from "./gateway-frames.js";

export interface GatewayTarget {
  hostId: string;
  environmentId: string;
  /** Isolated, separately authorized native desktop view on a shared socket. */
  viewId?: string;
}
type Confirm = (challengeId: string, methods: string[], signal: AbortSignal) => Promise<string>;
type Pending = {
  target: GatewayTarget;
  resolve: (link: ComputerLink) => void;
  refuse: (error: GatewayError) => void;
};
export class GatewayError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
const definitive = new Set([
  "confirm_required",
  "computer_reauth",
  "client_upgrade_required",
  "access_removed",
  "denied",
  "login_expired",
  "device_revoked",
  "upgrade_required",
  "target_unavailable",
]);

// The hook uses the event-property subset of WebSocket. Keep early auth.ok and
// the first snapshot until React mounts the new screen. Never queue user writes.
class ComputerLink {
  readyState: number = 0;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number; reason: string }) => void;
  onerror?: () => void;
  readonly reader = new GatewayReader(4194304);
  private buffer: string[] = [];
  private size = 0;
  private expiry: ReturnType<typeof setTimeout>;
  private attached = false;
  private serial = 0;
  constructor(
    readonly id: string,
    readonly target: GatewayTarget,
    private readonly owner: GatewayClient,
    readonly expiresAt?: number,
  ) {
    this.expiry = setTimeout(
      () => this.close(),
      target.viewId && expiresAt ? Math.max(1, expiresAt - Date.now()) : 15000,
    );
  }
  activate() {
    if (this.attached || this.readyState !== 0) throw new GatewayError("replaced");
    this.attached = true;
    clearTimeout(this.expiry);
    this.readyState = 1;
    this.onopen?.();
    for (const data of this.buffer) if (this.readyState === 1) this.onmessage?.({ data });
    this.buffer = [];
  }
  accept(data: string) {
    if (this.readyState === 1) this.onmessage?.({ data });
    else if (this.readyState === 0) {
      if (this.buffer.length >= 128 || (this.size += data.length) > 4194304) return this.close();
      this.buffer.push(data);
    }
  }
  send(data: string) {
    if (this.readyState !== 1) throw new GatewayError("computer_offline");
    const frames = gatewayFrames(this.id, data, 1048576, String(++this.serial));
    try {
      for (const part of frames) this.owner.write(part);
    } catch (error) {
      this.close();
      throw error;
    }
  }
  close() {
    this.owner.release(this, "client_closed", true);
  }
  finish(reason: string) {
    if (this.readyState === 3) return;
    clearTimeout(this.expiry);
    this.readyState = 3;
    this.buffer = [];
    this.onclose?.({ code: definitive.has(reason) ? 4407 : 1006, reason });
  }
}

export class GatewayClient {
  private socket?: WebSocket;
  private opening?: Promise<void>;
  private rejectOpen?: (reason: Error) => void;
  private serial = 0;
  private generation = 0;
  private revision = 0;
  private pending = new Map<string, Pending>();
  private links = new Map<string, ComputerLink>();
  private openingTargets = new Map<string, Promise<ComputerLink>>();
  private hosts = new Map<string, GatewayTarget & { state: string; name: string }>();
  private lastSeen = 0;
  private watchdog?: ReturnType<typeof setInterval>;
  constructor(
    private readonly options: {
      socket: () => Promise<WebSocket>;
      deviceId?: string;
      onEnd?: (reason: string) => void;
      changed?: (hosts: ReadonlyArray<GatewayTarget & { state: string; name: string }>) => void;
    },
  ) {}
  private async connect() {
    if (this.socket?.readyState === 1 && !this.rejectOpen) return;
    if (this.opening) return this.opening;
    if (this.socket) this.close("gateway_unavailable");
    const epoch = ++this.generation;
    const started = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (epoch === this.generation && this.rejectOpen) this.close("gateway_unavailable");
      }, 12000);
      this.rejectOpen = (error) => {
        clearTimeout(timeout);
        reject(error);
      };
      void this.options
        .socket()
        .then((ws) => {
          if (epoch !== this.generation) {
            ws.close();
            return;
          }
          let snapshot: any;
          this.socket = ws;
          this.lastSeen = Date.now();
          ws.onopen = () => {
            if (this.socket === ws) this.write(JSON.stringify({ type: "hello", versions: [1] }));
          };
          ws.onerror = ws.onclose = () => {
            if (this.socket === ws) this.close("gateway_unavailable");
          };
          ws.onmessage = (e) => {
            if (this.socket !== ws) return;
            try {
              if (typeof e.data !== "string" || new TextEncoder().encode(e.data).length > 65536)
                throw Error();
              this.lastSeen = Date.now();
              const frame = JSON.parse(e.data);
              if (frame.type === "closed" && frame.scope === "connection") {
                this.close(
                  frame.reason === "upgrade_required" && frame.upgradeTarget === "client"
                    ? "client_upgrade_required"
                    : frame.reason,
                );
                return;
              }
              if (this.rejectOpen) {
                if (
                  (snapshot
                    ? frame.type !== "event" ||
                      frame.name !== "snapshot_page" ||
                      frame.revision !== snapshot.revision ||
                      frame.deviceId !== snapshot.deviceId ||
                      frame.pages !== snapshot.pages ||
                      frame.page !== snapshot.page + 1
                    : frame.type !== "welcome" || frame.version !== 1 || (frame.page ?? 0) !== 0) ||
                  typeof frame.deviceId !== "string" ||
                  !frame.deviceId ||
                  (this.options.deviceId !== undefined &&
                    frame.deviceId !== this.options.deviceId) ||
                  !Array.isArray(frame.computers) ||
                  !Number.isSafeInteger(frame.revision) ||
                  frame.revision < 0 ||
                  (frame.pages !== undefined &&
                    (!Number.isSafeInteger(frame.pages) ||
                      frame.pages < 1 ||
                      frame.pages > 32 ||
                      !Number.isSafeInteger(frame.page) ||
                      frame.page >= frame.pages))
                )
                  throw Error();
                if (snapshot) frame.computers = snapshot.computers.concat(frame.computers);
                if (frame.page + 1 < frame.pages) {
                  snapshot = frame;
                  return;
                }
                snapshot = undefined;
                const ids = new Set();
                for (const host of frame.computers) {
                  if (
                    typeof host?.hostId !== "string" ||
                    !host.hostId ||
                    typeof host.environmentId !== "string" ||
                    ids.has(host.hostId)
                  )
                    throw Error();
                  ids.add(host.hostId);
                }
                this.revision = frame.revision;
                this.hosts = new Map(
                  frame.computers.map((h: GatewayTarget & { state: string; name: string }) => [
                    h.hostId,
                    h,
                  ]),
                );
                this.options.changed?.([...this.hosts.values()]);
                this.rejectOpen = undefined;
                clearTimeout(timeout);
                this.watchdog = setInterval(() => {
                  if (this.socket !== ws) return;
                  if (Date.now() - this.lastSeen > 55000) return this.close("gateway_unavailable");
                  try {
                    this.write(JSON.stringify({ type: "ping", nonce: String(++this.serial) }));
                  } catch {
                    this.close("gateway_unavailable");
                  }
                }, 25000);
                resolve();
                return;
              }
              this.receive(frame);
            } catch {
              this.close("invalid_message");
            }
          };
        })
        .catch(() => {
          if (epoch === this.generation) this.close("gateway_unavailable");
        });
    });
    this.opening = started;
    try {
      await started;
    } finally {
      if (this.opening === started) this.opening = undefined;
    }
  }
  write(raw: string) {
    const ws = this.socket;
    if (ws?.readyState !== 1 || ws.bufferedAmount > 4194304)
      throw new GatewayError("gateway_unavailable");
    ws.send(raw);
  }
  private receive(m: any) {
    if (m.type === "pong") return;
    if (m.type === "event") {
      if (m.revision !== this.revision + 1) throw Error();
      this.revision = m.revision;
      if (m.name === "computer_changed") {
        if (m.action === "remove") this.hosts.delete(m.hostId);
        else if (m.action === "upsert") this.hosts.set(m.computer.hostId, m.computer);
        else throw Error();
        this.options.changed?.([...this.hosts.values()]);
      } else if (m.name !== "devices_changed") throw Error();
      return;
    }
    if (m.type === "opened" || m.type === "refused") {
      const p = this.pending.get(m.requestId);
      if (m.type === "refused") {
        if (p)
          p.refuse(
            Object.assign(new GatewayError(m.reason), {
              challengeId: m.challengeId,
              methods: m.methods,
            }),
          );
        return;
      }
      if (typeof m.channelId !== "string" || !m.channelId || this.links.has(m.channelId))
        throw Error();
      if (!p) {
        this.write(
          JSON.stringify({ type: "close", channelId: m.channelId, reason: "client_closed" }),
        );
        return;
      }
      if (m.hostId !== p.target.hostId || m.environmentId !== p.target.environmentId) throw Error();
      if (
        p.target.viewId &&
        (!Number.isSafeInteger(m.expiresAt) ||
          m.expiresAt <= Date.now() ||
          m.expiresAt > Date.now() + 660000)
      )
        throw Error();
      const link = new ComputerLink(m.channelId, p.target, this, m.expiresAt);
      this.links.set(link.id, link);
      p.resolve(link);
      return;
    }
    const link = this.links.get(m.channelId);
    if (!link) return;
    if (m.type === "closed") return this.release(link, m.reason, false);
    try {
      const data = link.reader.read(m);
      if (data !== undefined) link.accept(data);
    } catch {
      this.release(link, "invalid_message", true);
    }
  }
  private request(
    target: GatewayTarget,
    signal: AbortSignal,
    verification?: { challengeId: string; proof: string },
  ) {
    return new Promise<ComputerLink>((resolve, reject) => {
      signal.throwIfAborted();
      const requestId = String(++this.serial);
      const clear = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        this.pending.delete(requestId);
      };
      const cancel = () => {
        clear();
        try {
          this.write(JSON.stringify({ type: "close", requestId, reason: "client_closed" }));
        } catch {}
        reject(new GatewayError(signal.aborted ? "client_closed" : "gateway_unavailable"));
      };
      const timeout = setTimeout(cancel, 10000);
      signal.addEventListener("abort", cancel, { once: true });
      this.pending.set(requestId, {
        target,
        resolve: (v) => {
          clear();
          resolve(v);
        },
        refuse: (e) => {
          clear();
          reject(e);
        },
      });
      try {
        this.write(
          JSON.stringify({
            type: "open",
            requestId,
            hostId: target.hostId,
            environmentId: target.environmentId,
            ...(target.viewId && { viewId: target.viewId }),
            ...verification,
          }),
        );
      } catch (error) {
        clear();
        reject(error);
      }
    });
  }
  async prepare(target: GatewayTarget, signal: AbortSignal, confirm?: Confirm) {
    signal.throwIfAborted();
    const key = JSON.stringify([target.hostId, target.environmentId, target.viewId]);
    const existing = this.openingTargets.get(key);
    if (existing) return existing;
    const task = this.establish(target, signal, confirm);
    this.openingTargets.set(key, task);
    try {
      return await task;
    } finally {
      if (this.openingTargets.get(key) === task) this.openingTargets.delete(key);
    }
  }
  private async establish(target: GatewayTarget, signal: AbortSignal, confirm?: Confirm) {
    await this.connect();
    signal.throwIfAborted();
    const current = this.hosts.get(target.hostId);
    if (current?.environmentId !== target.environmentId)
      throw new GatewayError("target_unavailable");
    for (const link of this.links.values())
      if (link.target.hostId === target.hostId && link.target.viewId === target.viewId) {
        if (link.target.environmentId === target.environmentId && link.readyState === 0)
          return link;
        throw new GatewayError("busy");
      }
    const epoch = this.generation;
    try {
      return await this.request(target, signal);
    } catch (error) {
      const challenge = error as GatewayError & { challengeId: string; methods: string[] };
      if (
        !confirm ||
        challenge.reason !== "confirm_required" ||
        typeof challenge.challengeId !== "string" ||
        !Array.isArray(challenge.methods)
      )
        throw error;
      const proof = await confirm(challenge.challengeId, challenge.methods, signal);
      if (epoch !== this.generation) throw new GatewayError("gateway_unavailable");
      return this.request(target, signal, { challengeId: challenge.challengeId, proof });
    }
  }
  // Synchronous facade for useRemoteSocket, including the connecting state.
  openSocket(target: GatewayTarget): WebSocket {
    const abort = new AbortController();
    let link: ComputerLink | undefined;
    const view = {
      readyState: 0 as number,
      onopen: undefined as undefined | (() => void),
      onmessage: undefined as undefined | ((e: { data: string }) => void),
      onclose: undefined as undefined | ((e: { code: number; reason: string }) => void),
      close: () => {
        abort.abort();
        link?.close();
        view.readyState = 3;
      },
      send: (data: string) => {
        if (!link) throw new GatewayError("computer_offline");
        link.send(data);
      },
    };
    const closed = (event: { code: number; reason: string }) => {
      view.readyState = 3;
      view.onclose?.(event);
    };
    void this.prepare(target, abort.signal)
      .then((channel) => {
        if (abort.signal.aborted) {
          channel.close();
          return;
        }
        link = channel;
        link.onopen = () => {
          view.readyState = 1;
          view.onopen?.();
        };
        link.onmessage = (e) => view.onmessage?.(e);
        link.onclose = closed;
        link.activate();
      })
      .catch((error) => {
        const reason = error instanceof GatewayError ? error.reason : "gateway_unavailable";
        if (!abort.signal.aborted) closed({ code: definitive.has(reason) ? 4407 : 1006, reason });
      });
    return view as unknown as WebSocket;
  }
  channel(target: GatewayTarget) {
    const link = [...this.links.values()].find(
      (l) =>
        l.target.hostId === target.hostId &&
        l.target.environmentId === target.environmentId &&
        l.target.viewId === target.viewId,
    );
    if (!link || link.readyState !== 1) throw new GatewayError("computer_offline");
    return link.id;
  }
  release(link: ComputerLink, reason: string, notify: boolean) {
    if (this.links.get(link.id) !== link) return;
    this.links.delete(link.id);
    if (notify)
      try {
        this.write(JSON.stringify({ type: "close", channelId: link.id, reason }));
      } catch {}
    link.finish(reason);
  }
  close(reason = "client_closed") {
    this.generation++;
    clearInterval(this.watchdog);
    this.rejectOpen?.(new GatewayError(reason));
    this.rejectOpen = undefined;
    this.opening = undefined;
    const ws = this.socket;
    this.socket = undefined;
    ws?.close();
    this.hosts.clear();
    this.openingTargets.clear();
    for (const p of this.pending.values()) p.refuse(new GatewayError(reason));
    for (const l of this.links.values()) this.release(l, reason, false);
    this.options.onEnd?.(reason);
  }
}
