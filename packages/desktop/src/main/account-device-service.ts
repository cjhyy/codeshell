import { EventEmitter } from "node:events";
import { GatewayClient } from "@cjhyy/code-shell-web/gateway-client";
import { deviceMessageContent } from "../host/remote/device-message.js";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { AccountRemoteAuthorization } from "./account-device-passkey.js";
import type { MobileImageAttachment } from "@cjhyy/code-shell-core";
import type {
  AccountDeviceConnection,
  AccountDeviceEvent,
  AccountDeviceProject,
  AccountExecutionDevice,
} from "../shared/account-device.js";

export interface AccountDeviceIdentity {
  origin: string;
  accountId: string;
}
interface AccountDirectoryContext {
  identity: AccountDeviceIdentity;
  directory: string;
  token: string;
  signal: AbortSignal;
  assert(): void;
}
interface AccountExecutionContext extends AccountDirectoryContext {
  sourceProof: { sourceHostId: string; sourceDeviceCredential: string };
}
interface DeviceRecord extends AccountExecutionDevice {
  publicOrigin: string;
}
type Socket = Pick<WebSocket, "on" | "once" | "send" | "close" | "readyState">;
type View = Awaited<ReturnType<GatewayClient["prepare"]>>;
// No renderer receives a channel, account credential or Host token. Each view
// only emits the Host frames of its own independently authenticated visitor.
function windowSocket(view: View): Socket {
  const events = new EventEmitter();
  const socket = Object.assign(events, {
    get readyState() {
      return view.readyState;
    },
    send: (text: string) => view.send(text),
    close: () => view.close(),
  });
  Object.defineProperty(socket, "readyState", { get: () => view.readyState });
  view.onmessage = ({ data }) => events.emit("message", data);
  view.onclose = () => events.emit("close");
  queueMicrotask(() => {
    try {
      view.activate();
    } catch {
      events.emit("close");
    }
  });
  return socket as unknown as Socket;
}
interface Connection extends AccountDeviceConnection {
  owner: number;
  identity: AccountDeviceIdentity;
  socket: Socket;
  alive: boolean;
  approvals: Map<string, { connectionId?: string; generation?: number; submitted?: boolean }>;
  submissions: Set<string>;
  expires: ReturnType<typeof setTimeout>;
  expiresAt: number;
}
export interface AccountDeviceDependencies {
  authorizeTarget(input: AccountRemoteAuthorization): Promise<string>;
  identity(): AccountDeviceIdentity | undefined;
  credential(identity: AccountDeviceIdentity, signal: AbortSignal): Promise<string>;
  sourceProof(
    identity: AccountDeviceIdentity,
    signal: AbortSignal,
  ): Promise<{ sourceHostId: string; sourceDeviceCredential: string }>;
  /** Must return the validated same-origin Account relay capability. */
  relayOrigin(identity: AccountDeviceIdentity, scope: "directory" | "dispatch"): Promise<string>;
  fetch?: typeof fetch;
  socket?: (url: string, headers: Record<string, string>) => Socket;
}
const boundedId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const same = (a: AccountDeviceIdentity | undefined, b: AccountDeviceIdentity) =>
  a?.origin === b.origin && a.accountId === b.accountId;
function origin(value: unknown): string {
  if (typeof value !== "string") throw new Error("电脑目录地址无效。");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.username || url.password)
    throw new Error("电脑目录需要可信 HTTPS 地址。");
  return value;
}

/** Adapter for the existing Host/mobile transport; it never executes tasks locally. */
export class AccountDeviceService {
  private epoch = 0;
  private gateway?: { identity: AccountDeviceIdentity; client: GatewayClient };
  private dispatchClient(ctx: AccountExecutionContext) {
    if (this.gateway && same(this.gateway.identity, ctx.identity)) return this.gateway.client;
    this.gateway?.client.close();
    const identity = ctx.identity;
    const client = new GatewayClient({
      socket: async () => {
        const token = await this.deps.credential(identity, AbortSignal.timeout(10000));
        if (!same(this.deps.identity(), identity) || this.gateway?.identity !== identity)
          throw Error("账号已更换。");
        return new WebSocket(
          identity.origin.replace(/^https:/, "wss:") + "/api/v1/gateway/client",
          {
            headers: { Authorization: "Bearer " + token, Origin: identity.origin },
            handshakeTimeout: 10000,
            maxPayload: 65536,
            followRedirects: false,
            perMessageDeflate: false,
          },
        ) as unknown as globalThis.WebSocket;
      },
    });
    this.gateway = { identity, client };
    return client;
  }
  private operations = new Map<AbortController, number | undefined>();
  private connections = new Map<string, Connection>();
  private resumes = new Map<string, Promise<AccountDeviceConnection>>();
  private prepared = new Map<
    string,
    {
      owner: number;
      sourceHostId: string;
      identity: AccountDeviceIdentity;
      target: DeviceRecord;
      grant: { deviceId?: string; secretHash?: string; expiresAt: number };
      view?: View;
      headers: Record<string, string>;
      projects: AccountDeviceProject[];
    }
  >();
  private sink: (owner: number, event: AccountDeviceEvent) => void = () => {};
  constructor(private readonly deps: AccountDeviceDependencies) {}
  setEventSink(sink: (owner: number, event: AccountDeviceEvent) => void): void {
    this.sink = sink;
  }
  private async accountOperation<T>(
    scope: "directory" | "dispatch",
    run: (ctx: AccountDirectoryContext) => Promise<T>,
    owner?: number,
  ): Promise<T> {
    const identity = this.deps.identity();
    if (!identity) throw new Error("请先登录账号。");
    const revision = this.epoch;
    const controller = new AbortController();
    this.operations.set(controller, owner);
    const assert = () => {
      if (
        controller.signal.aborted ||
        revision !== this.epoch ||
        !same(this.deps.identity(), identity)
      )
        throw new Error("账号授权已结束。");
    };
    try {
      const directory = origin(await this.deps.relayOrigin(identity, scope));
      if (directory !== origin(identity.origin))
        throw new Error("账号中继能力必须与账号服务同源。");
      assert();
      const token = await this.deps.credential(identity, controller.signal);
      assert();
      return await run({
        identity,
        directory,
        token,
        signal: controller.signal,
        assert,
      });
    } finally {
      this.operations.delete(controller);
    }
  }
  private operation<T>(
    run: (ctx: AccountExecutionContext) => Promise<T>,
    owner?: number,
  ): Promise<T> {
    return this.accountOperation(
      "dispatch",
      async (ctx) => {
        const sourceProof = await this.deps.sourceProof(ctx.identity, ctx.signal);
        ctx.assert();
        if (!boundedId(sourceProof.sourceHostId) || !boundedId(sourceProof.sourceDeviceCredential))
          throw new Error("本机设备授权已失效。");
        return run({ ...ctx, sourceProof });
      },
      owner,
    );
  }
  private async json(
    url: string,
    signal: AbortSignal,
    headers: Record<string, string>,
    body?: unknown,
  ) {
    let response: Response;
    try {
      response = await (this.deps.fetch ?? fetch)(url, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        headers: { ...headers, Origin: new URL(url).origin, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error("电脑连接失败，请检查在线状态后重新连接。操作不会自动重发。");
    }
    if (!response.ok)
      throw new Error(
        response.status === 401 || response.status === 403
          ? "电脑授权已失效，请重新连接。"
          : response.status === 409 || response.status === 503
            ? "电脑当前离线，无法派发任务。"
            : "电脑服务拒绝了请求，请检查服务版本。",
      );
    const reader = response.body?.getReader();
    if (!reader) throw new Error("电脑服务响应为空。");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > 1_048_576) {
        await reader.cancel();
        throw new Error("电脑服务响应过大。");
      }
      chunks.push(next.value);
    }
    const bytes = Buffer.concat(chunks).toString("utf8");
    try {
      return JSON.parse(bytes);
    } catch {
      throw new Error("电脑服务响应无效。");
    }
  }
  private async directoryHosts(ctx: {
    directory: string;
    token: string;
    signal: AbortSignal;
  }): Promise<DeviceRecord[]> {
    const value = await this.json(`${ctx.directory}/api/v1/remote-hosts`, ctx.signal, {
      Authorization: `Bearer ${ctx.token}`,
    });
    if (!Array.isArray(value?.hosts)) throw new Error("服务尚不支持账号电脑目录，需要升级。");
    return value.hosts.map((device: any) => {
      if (
        !boundedId(device.hostId) ||
        !boundedId(device.environmentId) ||
        typeof device.name !== "string" ||
        typeof device.online !== "boolean" ||
        typeof device.revoked !== "boolean"
      )
        throw new Error("电脑目录响应无效。");
      return {
        hostId: device.hostId,
        environmentId: device.environmentId,
        name: device.name.slice(0, 160),
        online: device.online,
        revoked: device.revoked,
        protocolVersion: device.protocolVersion,
        publicOrigin: origin(device.publicOrigin),
        lastOnlineAt: device.lastOnlineAt,
      };
    });
  }
  async list(owner?: number): Promise<AccountExecutionDevice[]> {
    // Browsing the account's computers does not enroll or authorize this
    // computer as an execution source. Those proofs remain dispatch-only.
    return this.accountOperation(
      "directory",
      async (ctx) => {
        const devices = await this.directoryHosts(ctx);
        ctx.assert();
        return devices.map(({ publicOrigin: _private, ...device }) => device);
      },
      owner,
    );
  }
  private async target(
    ctx: AccountExecutionContext,
    hostId: string,
    owner: number,
    consume = false,
  ) {
    if (!boundedId(hostId)) throw new Error("请选择执行电脑。");
    const target = (await this.directoryHosts(ctx)).find((item) => item.hostId === hostId);
    ctx.assert();
    if (!target || target.revoked) throw new Error("这台电脑未获该账号授权。");
    if (!target.online) throw new Error("电脑当前离线，无法派发任务。");
    const key = JSON.stringify([owner, hostId]);
    for (const [cachedKey, cached] of this.prepared)
      if (cached.grant.expiresAt <= Date.now() || cached.view?.readyState === 3) {
        cached.view?.close();
        this.prepared.delete(cachedKey);
      }
    const prepared = this.prepared.get(key);
    this.prepared.delete(key);
    if (
      prepared &&
      same(prepared.identity, ctx.identity) &&
      prepared.sourceHostId === ctx.sourceProof.sourceHostId &&
      prepared.target.environmentId === target.environmentId &&
      prepared.target.publicOrigin === target.publicOrigin &&
      prepared.grant.expiresAt > Date.now()
    ) {
      if (!consume) this.prepared.set(key, prepared);
      return prepared;
    }
    prepared?.view?.close();
    const authorization = await this.deps.authorizeTarget({
      origin: ctx.directory,
      token: ctx.token,
      hostId,
      environmentId: target.environmentId,
      ...ctx.sourceProof,
      signal: ctx.signal,
    });
    ctx.assert();
    let listed: any,
      grant: {
        deviceId?: string;
        secretHash?: string;
        hostId?: string;
        environmentId?: string;
        hostAccessToken?: string;
        expiresAt: number;
      },
      headers: Record<string, string> = {},
      view: View | undefined;
    try {
      if (process.env.CODESHELL_GATEWAY_V1 === "1") {
        const bearer = { Authorization: "Bearer " + ctx.token };
        view = await this.dispatchClient(ctx).prepare(
          { ...target, viewId: randomUUID() },
          ctx.signal,
          async (challengeId, methods) => {
            if (!methods.includes("dispatch")) throw Error("请更新执行电脑。");
            const result = await this.json(
              ctx.directory + "/api/v1/gateway/confirmations",
              ctx.signal,
              bearer,
              { method: "dispatch", challengeId, ...ctx.sourceProof, authorization },
            );
            ctx.assert();
            if (!boundedId(result?.proof)) throw Error("电脑授权无效。");
            return result.proof;
          },
        );
        ctx.assert();
        grant = { expiresAt: view.expiresAt! };
        listed = await this.json(
          ctx.directory +
            "/api/v1/gateway/hosts/" +
            encodeURIComponent(hostId) +
            "/api/v1/relay/projects",
          ctx.signal,
          { ...bearer, "X-CodeShell-Channel": view.id },
        );
        ctx.assert();
      } else {
        const handoff = await this.json(
          `${ctx.directory}/api/v1/remote-hosts/${encodeURIComponent(hostId)}/handoffs`,
          ctx.signal,
          { Authorization: `Bearer ${ctx.token}` },
          { environmentId: target.environmentId, ...ctx.sourceProof, authorization },
        );
        ctx.assert();
        if (
          handoff?.hostId !== hostId ||
          handoff.environmentId !== target.environmentId ||
          handoff.publicOrigin !== target.publicOrigin ||
          !boundedId(handoff.handoff) ||
          !boundedId(handoff.relayAccessToken)
        )
          throw new Error("电脑授权交接与目标不匹配。");
        const relayHeaders = { "X-CodeShell-Relay-Access": handoff.relayAccessToken };
        grant = await this.json(
          `${target.publicOrigin}/api/v1/relay/session`,
          ctx.signal,
          relayHeaders,
          { handoff: handoff.handoff },
        );
        ctx.assert();
        if (
          grant?.hostId !== hostId ||
          grant.environmentId !== target.environmentId ||
          !boundedId(grant.hostAccessToken) ||
          !boundedId(grant.deviceId) ||
          !boundedId(grant.secretHash) ||
          !Number.isFinite(grant.expiresAt) ||
          grant.expiresAt <= Date.now()
        )
          throw new Error("执行电脑返回的授权无效。");
        headers = { ...relayHeaders, "X-CodeShell-Host-Access": grant.hostAccessToken };
        listed = await this.json(
          `${target.publicOrigin}/api/v1/relay/projects`,
          ctx.signal,
          headers,
        );
        ctx.assert();
      }
      if (
        listed?.hostId !== hostId ||
        listed.environmentId !== target.environmentId ||
        !Array.isArray(listed.projects)
      )
        throw new Error("电脑项目目录与目标不匹配。");
      const projects: AccountDeviceProject[] = listed.projects.map((project: any) => {
        if (
          !boundedId(project.id) ||
          typeof project.name !== "string" ||
          typeof project.path !== "string"
        )
          throw new Error("电脑项目目录无效。");
        return { id: project.id, name: project.name, path: project.path };
      });
      const value = {
        owner,
        sourceHostId: ctx.sourceProof.sourceHostId,
        identity: ctx.identity,
        target,
        grant,
        view,
        headers,
        projects,
      };
      if (!consume) {
        while (this.prepared.size >= 128) {
          const oldest = this.prepared.keys().next().value!;
          this.prepared.get(oldest)?.view?.close();
          this.prepared.delete(oldest);
        }
        this.prepared.get(key)?.view?.close();
        this.prepared.set(key, value);
      }
      return value;
    } catch (error) {
      view?.close();
      throw error;
    }
  }
  async projects(owner: number, input: { hostId: string }): Promise<AccountDeviceProject[]> {
    return this.operation(
      async (ctx) => (await this.target(ctx, input?.hostId, owner)).projects,
      owner,
    );
  }
  connect(
    owner: number,
    input: { hostId: string; projectId: string },
  ): Promise<AccountDeviceConnection> {
    return this.establish(owner, input);
  }
  async resume(owner: number, input: { connectionId: string }): Promise<AccountDeviceConnection> {
    const previous = this.connections.get(input?.connectionId);
    if (!previous || previous.owner !== owner || !same(this.deps.identity(), previous.identity))
      throw new Error("原电脑会话已失效或不属于当前窗口。");
    const existing = this.resumes.get(previous.id);
    if (existing) return existing;
    this.disconnect(previous);
    const pending = this.establish(
      owner,
      { hostId: previous.hostId, projectId: previous.projectId },
      previous,
    );
    this.resumes.set(previous.id, pending);
    try {
      return await pending;
    } finally {
      if (this.resumes.get(previous.id) === pending) this.resumes.delete(previous.id);
    }
  }
  private establish(
    owner: number,
    input: { hostId: string; projectId: string },
    previous?: Connection,
  ): Promise<AccountDeviceConnection> {
    return this.operation(async (ctx) => {
      if (!previous && this.connections.size >= 128)
        throw new Error("打开的电脑会话过多，请关闭暂不使用的会话后再连接。");
      const historyNeedsReview = !!previous;
      const assertCurrent = () => {
        ctx.assert();
        if (previous && this.connections.get(previous.id) !== previous)
          throw new Error("原电脑会话恢复已取消。");
      };
      const { target, grant, headers, projects, view } = await this.target(
        ctx,
        input?.hostId,
        owner,
        true,
      );
      try {
        assertCurrent();
        if (previous && target.environmentId !== previous.environmentId)
          throw new Error("电脑环境已更换，不能恢复原会话。");
        if (!projects.some((project) => project.id === input.projectId))
          throw new Error("请选择执行电脑的实际项目。");
      } catch (e) {
        view?.close();
        throw e;
      }
      const url = new URL("/ws", target.publicOrigin);
      url.protocol = "wss:";
      const socketHeaders = { ...headers, Origin: target.publicOrigin };
      const socket = view
        ? windowSocket(view)
        : (this.deps.socket?.(url.href, socketHeaders) ??
          new WebSocket(url, {
            headers: socketHeaders,
            followRedirects: false,
            maxPayload: 1_048_576,
          }));
      const id = previous?.id ?? randomUUID();
      const requestId = randomUUID();
      let connection: Connection | undefined;
      let ended = false;
      let acknowledged = false;
      const buffered: any[] = [];
      let bufferedBytes = 0;
      const closePending = () => socket.close();
      ctx.signal.addEventListener("abort", closePending, { once: true });
      try {
        const sessionId = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            ended = true;
            socket.close();
            reject(new Error("电脑会话连接超时；没有发送任务。"));
          }, 15_000);
          const fail = () => {
            ended = true;
            clearTimeout(timer);
            reject(new Error("电脑已断线；没有自动重发任务。"));
          };
          socket.on("error", () => {
            fail();
            socket.close();
          });
          socket.on("close", () => {
            fail();
            if (connection?.socket === socket) this.disconnect(connection);
          });
          const writeHandshake = (event: unknown) => {
            try {
              assertCurrent();
              socket.send(JSON.stringify(event));
            } catch {
              fail();
              socket.close();
            }
          };
          if (!view)
            socket.once("open", () =>
              writeHandshake({
                type: "auth.device",
                deviceId: grant.deviceId,
                secretHash: grant.secretHash,
              }),
            );
          let authenticated = false;
          socket.on("message", (bytes) => {
            if (ended) return;
            let event: any;
            try {
              event = JSON.parse(String(bytes));
            } catch {
              return;
            }
            if (event.type === "auth.failed") {
              fail();
              socket.close();
              return;
            }
            if (!connection) {
              if (acknowledged) {
                bufferedBytes += Buffer.byteLength(String(bytes), "utf8");
                if (buffered.length >= 64 || bufferedBytes > 1_048_576) {
                  fail();
                  socket.close();
                  return;
                }
                buffered.push(event);
                return;
              }
              if (event.type === "auth.ok" && !authenticated) {
                authenticated = true;
                writeHandshake(
                  previous
                    ? { type: "session.select", sessionId: previous.sessionId }
                    : {
                        type: "session.create",
                        projectId: input.projectId,
                        permissionMode: "default",
                        clientRequestId: requestId,
                      },
                );
              }
              const selected =
                previous &&
                authenticated &&
                event.type === "permission.mode" &&
                event.sessionId === previous.sessionId;
              const created =
                !previous &&
                authenticated &&
                event.type === "chat.accepted" &&
                event.clientRequestId === requestId &&
                boundedId(event.sessionId) &&
                event.projectId === input.projectId;
              if (selected || created) {
                acknowledged = true;
                clearTimeout(timer);
                resolve(previous?.sessionId ?? event.sessionId);
              }
              if (
                event.type === "error" &&
                (event.clientRequestId === requestId || (previous && !event.clientRequestId))
              ) {
                fail();
                socket.close();
              }
              return;
            }
            if (this.connections.get(id) === connection && connection.socket === socket)
              this.receive(connection, event);
          });
        });
        assertCurrent();
        if (ended || socket.readyState !== 1 || grant.expiresAt <= Date.now())
          throw new Error("电脑授权已到期，请恢复原会话；没有发送任务。");
        const expires = setTimeout(
          () => {
            if (connection) this.disconnect(connection);
          },
          Math.max(1, grant.expiresAt - Date.now()),
        );
        expires.unref?.();
        connection = {
          id,
          owner,
          identity: ctx.identity,
          hostId: target.hostId,
          environmentId: target.environmentId,
          projectId: input.projectId,
          sessionId,
          socket,
          alive: true,
          approvals: new Map(),
          submissions: previous?.submissions ?? new Set(),
          expires,
          expiresAt: grant.expiresAt,
          ...(historyNeedsReview ? { historyNeedsReview: true } : {}),
        };
        this.connections.set(id, connection);
        // Socket listeners must not retain a chain of every retired transport.
        previous = undefined;
        for (const event of buffered) this.receive(connection, event);
        buffered.length = 0;
        return {
          id,
          hostId: target.hostId,
          environmentId: target.environmentId,
          projectId: input.projectId,
          sessionId,
          ...(historyNeedsReview ? { historyNeedsReview: true } : {}),
        };
      } catch (error) {
        socket.close();
        throw error;
      } finally {
        ctx.signal.removeEventListener("abort", closePending);
      }
    }, owner);
  }
  /** Keep the original task binding recoverable; only explicit close/logout discards it. */
  private disconnect(connection: Connection): void {
    if (this.connections.get(connection.id) !== connection || !connection.alive) return;
    connection.alive = false;
    clearTimeout(connection.expires);
    connection.socket.close();
    this.emit(connection, "disconnected");
  }
  private emit(
    connection: Connection,
    type: "event" | "disconnected",
    event?: Record<string, any>,
  ) {
    this.sink(connection.owner, {
      connectionId: connection.id,
      hostId: connection.hostId,
      environmentId: connection.environmentId,
      projectId: connection.projectId,
      sessionId: connection.sessionId,
      type,
      ...(event ? { event } : {}),
    });
  }
  private receive(connection: Connection, event: any): void {
    if (!connection.alive || !same(this.deps.identity(), connection.identity)) return;
    const session = event.sessionId ?? event.params?.sessionId;
    // Device-specific admission failures carry the submission ID rather than a Session.
    const admissionError =
      event.type === "error" && connection.submissions.has(event.clientMessageId);
    const approvalError = event.type === "error" && connection.approvals.has(event.approvalId);
    if (session !== connection.sessionId && !admissionError && !approvalError) return;
    if (admissionError || event.type === "chat.accepted")
      connection.submissions.delete(event.clientMessageId);
    const approval = event.method === "agent/approvalRequest" ? event.params : undefined;
    if (approval?.requestId) {
      const known = connection.approvals.get(approval.requestId);
      // A kept-open question is republished under the same route; an answer
      // already sent for it must stay one-shot.
      if (
        !known ||
        known.connectionId !== approval.connectionId ||
        known.generation !== approval.generation
      )
        connection.approvals.set(approval.requestId, {
          connectionId: approval.connectionId,
          generation: approval.generation,
        });
    }
    const resolution =
      event.method === "agent/approvalResolved"
        ? event.params
        : event.type === "approval.resolved"
          ? { ...event, requestId: event.approvalId }
          : undefined;
    if (resolution) {
      const pending = connection.approvals.get(resolution.requestId);
      if (
        pending &&
        pending.connectionId === resolution.connectionId &&
        pending.generation === resolution.generation
      )
        connection.approvals.delete(resolution.requestId);
    }
    this.emit(connection, "event", event);
  }
  private require(owner: number, id: string): Connection {
    const connection = this.connections.get(id);
    if (
      !connection ||
      connection.owner !== owner ||
      !connection.alive ||
      connection.expiresAt <= Date.now() ||
      connection.socket.readyState !== 1 ||
      !same(this.deps.identity(), connection.identity)
    )
      throw new Error("执行电脑已断线或授权已结束，请重新连接；任务不会转到本机。");
    return connection;
  }
  private write(connection: Connection, event: unknown): void {
    try {
      connection.socket.send(JSON.stringify(event));
    } catch {
      throw Object.assign(new Error("发送结果未知，请核对原电脑；操作不会自动重发。"), {
        delivery: "unknown",
      });
    }
  }
  send(
    owner: number,
    input: { connectionId: string; text: string; attachments?: MobileImageAttachment[] },
  ): void {
    try {
      const connection = this.require(owner, input?.connectionId);
      if (connection.submissions.size)
        throw new Error("上一任务的接收结果尚未确认，请先核对原电脑；不会自动重发。");
      const content = deviceMessageContent(input);
      const clientMessageId = randomUUID();
      const frame = JSON.stringify({
        type: "chat.send",
        sessionId: connection.sessionId,
        clientMessageId,
        ...content,
      });
      if (Buffer.byteLength(frame, "utf8") > 1_048_576)
        throw new Error("任务和图片合计超过 1 MiB，请缩小图片后发送。");
      connection.submissions.add(clientMessageId);
      try {
        connection.socket.send(frame);
      } catch {
        throw Object.assign(new Error("发送结果未知，请核对原电脑；操作不会自动重发。"), {
          delivery: "unknown",
        });
      }
    } catch (error) {
      if ((error as { delivery?: unknown })?.delivery === "unknown") throw error;
      throw Object.assign(new Error(error instanceof Error ? error.message : "任务没有发送。"), {
        delivery: "not-sent",
      });
    }
  }
  stop(owner: number, input: { connectionId: string }): void {
    const connection = this.require(owner, input?.connectionId);
    this.write(connection, { type: "run.stop", sessionId: connection.sessionId });
  }
  approve(
    owner: number,
    input: {
      connectionId: string;
      approvalId: string;
      workerConnectionId?: string;
      generation?: number;
      approved: boolean;
      answer?: string;
    },
  ): void {
    const connection = this.require(owner, input?.connectionId);
    const route = connection.approvals.get(input.approvalId);
    if (
      !route ||
      route.submitted ||
      route.connectionId !== input.workerConnectionId ||
      route.generation !== input.generation ||
      typeof input.approved !== "boolean" ||
      (input.answer !== undefined &&
        (typeof input.answer !== "string" || input.answer.length > 10_000))
    )
      throw new Error("审批已过期或不属于该电脑会话。");
    route.submitted = true;
    this.write(connection, {
      type: "approval.respond",
      sessionId: connection.sessionId,
      approvalId: input.approvalId,
      connectionId: route.connectionId,
      generation: route.generation,
      decision: input.approved ? "approve" : "reject",
      scope: "once",
      ...(input.answer === undefined ? {} : { answer: input.answer }),
    });
  }
  close(owner: number, input: { connectionId: string }): void {
    const connection = this.connections.get(input?.connectionId);
    if (!connection || connection.owner !== owner) return;
    this.connections.delete(connection.id);
    clearTimeout(connection.expires);
    connection.alive = false;
    connection.socket.close();
    this.emit(connection, "disconnected");
  }
  releaseOwner(owner: number): void {
    for (const [key, prepared] of this.prepared)
      if (prepared.owner === owner) {
        prepared.view?.close();
        this.prepared.delete(key);
      }
    for (const [operation, operationOwner] of this.operations)
      if (operationOwner === owner) operation.abort();
    for (const connection of [...this.connections.values()])
      if (connection.owner === owner) this.close(owner, { connectionId: connection.id });
  }
  /** Identity retirement never sends Stop to local/LAN sessions or rewrites running task ownership. */
  retireIdentity(): void {
    this.epoch++;
    this.gateway?.client.close();
    this.gateway = undefined;
    this.prepared.clear();
    for (const operation of this.operations.keys()) operation.abort();
    for (const connection of [...this.connections.values()])
      this.close(connection.owner, { connectionId: connection.id });
  }
}
