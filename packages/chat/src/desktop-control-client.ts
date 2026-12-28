import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { BoundSessionDisposition } from "./bound-session-chat.js";
import type { DesktopGatewayConfig } from "./config.js";
import {
  DESKTOP_CONTROL_PROTOCOL_VERSION,
  type DesktopControlDescriptor,
  type DesktopControlEvent,
  type DesktopControlEventPage,
  type DesktopControlEventResult,
  type MobileRemoteOpenResult,
  type MobileRemoteStatus,
  type PetChatRequest,
  type PetChatResult,
} from "./protocol.js";
import { raceAbort } from "./lifecycle.js";
import { deliveryFailureReason } from "./channel.js";

type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; stdio: "ignore" },
) => ChildProcess;

export interface DesktopControlClientOptions {
  fetch?: typeof fetch;
  spawn?: SpawnFn;
  readDescriptor?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

export interface DesktopEventWatchOptions {
  checkpointPath?: string;
  /** Keep the gateway available while waiting for a valid notification checkpoint. */
  retryCheckpointRead?: boolean;
  onError?: (error: unknown) => void;
  onRecovered?: () => void;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface DesktopEventContext {
  streamId: string;
  /**
   * Whether Desktop still wants this event sent (not revoked, expired or
   * settled). Asked right before every platform send; absent: always.
   */
  isLive?: () => Promise<boolean>;
}

/** A handled event that was not (fully) sent, and why; nothing means delivered. */
export type DesktopEventDelivery =
  | { outcome: "delivered" }
  | { outcome: "expired" | "revoked" | "unauthorized" };

/** How a handler failure is reported: a platform send was made, and on which kind of channel. */
interface DeliveryFailureFacts {
  attempted?: unknown;
  idempotent?: unknown;
}

function failureResult(
  error: unknown,
): Pick<DesktopControlEventResult, "outcome" | "attempted" | "idempotent" | "error" | "reason"> {
  const facts = (error && typeof error === "object" ? error : {}) as DeliveryFailureFacts;
  const message = error instanceof Error ? error.message : String(error);
  const reason = deliveryFailureReason(error);
  return {
    outcome: "failed",
    attempted: facts.attempted === true,
    idempotent: facts.idempotent === true,
    error: message.slice(0, 500),
    ...(reason && { reason }),
  };
}

interface DesktopEventCheckpoint {
  version: 1;
  streamId: string;
  cursor: number;
}

const MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_DESKTOP_EVENT_CHECKPOINT_BYTES = 16 * 1024;

export class DesktopControlUnavailableError extends Error {
  constructor(message = "桌面端未在线") {
    super(message);
    this.name = "DesktopControlUnavailableError";
  }
}

export class DesktopControlOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopControlOperationError";
  }
}

export class DesktopControlClient {
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: SpawnFn;
  private readonly readDescriptorFn: () => Promise<string>;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(
    private readonly config: DesktopGatewayConfig,
    opts: DesktopControlClientOptions = {},
  ) {
    this.fetchFn = opts.fetch ?? fetch;
    this.spawnFn = opts.spawn ?? spawn;
    this.readDescriptorFn =
      opts.readDescriptor ?? (() => readSecureDescriptor(this.config.descriptorPath));
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async open(): Promise<MobileRemoteOpenResult> {
    await this.ensureDesktopAvailable();
    return this.request<MobileRemoteOpenResult>("POST", "/v1/open", 120_000);
  }

  async close(): Promise<void> {
    await this.request<{ closed: boolean }>("POST", "/v1/close", 15_000);
  }

  status(): Promise<MobileRemoteStatus> {
    return this.request<MobileRemoteStatus>("GET", "/v1/status", 5_000);
  }

  pairingUrl(): Promise<{ pairingUrl: string; expiresAt: number }> {
    return this.request("POST", "/v1/pairing-url", 10_000);
  }

  async petChat(input: PetChatRequest): Promise<PetChatResult> {
    await this.ensureDesktopAvailable();
    type Pending = { pending: true; requestId: string };
    let result = await this.request<PetChatResult | Pending>(
      "POST",
      "/v1/pet/chat/start",
      30_000,
      input,
    );
    while (result && typeof result === "object" && "pending" in result && result.pending === true) {
      if (typeof result.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(result.requestId)) {
        throw new DesktopControlUnavailableError("桌面端返回了无效请求标识，消息将重试");
      }
      result = await this.request<PetChatResult | Pending>(
        "GET",
        `/v1/pet/chat/result/${result.requestId}?waitMs=25000`,
        35_000,
      );
    }
    if (
      !result ||
      typeof result !== "object" ||
      !("text" in result) ||
      typeof result.text !== "string" ||
      !("petSessionId" in result) ||
      typeof result.petSessionId !== "string" ||
      !result.petSessionId
    ) {
      throw new DesktopControlUnavailableError("桌面端未返回完整的 Mimi 结果，消息将重试");
    }
    return result;
  }

  /**
   * Ask the host where one inbound message should go. Short timeout on
   * purpose: this only records the routing decision, and the Session's answer
   * returns later through the durable outbox.
   */
  async routeBoundSessionMessage(input: {
    channel: string;
    target: string;
    senderId: string;
    messageId?: string;
    text: string;
    hasAttachments?: boolean;
    isDirectMessage: boolean;
  }): Promise<BoundSessionDisposition> {
    await this.ensureDesktopAvailable();
    return this.request("POST", "/v1/session/route", 20_000, input);
  }

  events(after = 0, waitMs = 25_000, signal?: AbortSignal): Promise<DesktopControlEventPage> {
    if (!Number.isSafeInteger(after) || after < 0 || waitMs < 0 || waitMs > 25_000) {
      throw new Error("invalid desktop event cursor");
    }
    return this.request(
      "GET",
      `/v1/events?after=${after}&waitMs=${Math.floor(waitMs)}`,
      waitMs + 5_000,
      undefined,
      signal,
    );
  }

  /** Report what became of one served event (see {@link DesktopControlEventResult}). */
  async reportEventResult(result: DesktopControlEventResult): Promise<void> {
    const body = await this.request<{ recorded?: unknown }>(
      "POST",
      "/v1/events/result",
      10_000,
      result,
    );
    // Desktop did not take it (the copy changed under it, or its stream did):
    // read the page again rather than move past an unrecorded result.
    if (body?.recorded === false) {
      throw new DesktopControlUnavailableError("桌面端未记录该事件结果，将重新读取事件");
    }
  }

  /** Whether Desktop still wants this event sent; asked right before each platform send. */
  async isEventLive(streamId: string, eventId: number): Promise<boolean> {
    const body = await this.request<{ live?: unknown }>("POST", "/v1/events/live", 10_000, {
      streamId,
      eventId,
    });
    return body?.live === true;
  }

  /**
   * Deliver Desktop's events in order. Each event is tried once: its result
   * (delivered, failed, expired, revoked, unauthorized) is reported to
   * Desktop before the cursor moves past it, so a failing event never holds
   * up the ones behind it; Desktop retries it as a new copy or gives up.
   * Only Desktop being unreachable (or a cursor write failing) retries the
   * page, from the last checkpoint.
   */
  async watchEvents(
    signal: AbortSignal,
    handle: (
      event: DesktopControlEvent,
      context: DesktopEventContext,
    ) => Promise<DesktopEventDelivery | void>,
    options: DesktopEventWatchOptions = {},
  ): Promise<void> {
    let loaded = !options.checkpointPath;
    let streamId: string | undefined;
    let cursor = 0;
    let retryMs = options.retryBaseMs ?? 1_000;
    const retryMaxMs = options.retryMaxMs ?? 30_000;
    let recovering = false;
    while (!signal.aborted) {
      try {
        if (!loaded && options.checkpointPath) {
          const saved = await readEventCheckpoint(options.checkpointPath);
          // A missing file is normal only on the very first read. During repair
          // we must not replay events while the old file is being replaced.
          if (!saved && recovering) throw new Error("Waiting for a repaired checkpoint");
          streamId = saved?.streamId;
          cursor = saved?.cursor ?? 0;
          loaded = true;
          if (signal.aborted) return;
        }
        const page = await this.events(cursor, 25_000, signal);
        if ((streamId !== undefined && streamId !== page.streamId) || page.resetCursor === true) {
          // Reset before reading a replacement/rolled-back outbox or a high old
          // cursor could mask new events forever.
          streamId = page.streamId;
          cursor = 0;
          continue;
        }
        streamId = page.streamId;
        for (const event of page.events) {
          if (signal.aborted) return;
          const pageStream = page.streamId;
          let result: Omit<DesktopControlEventResult, "streamId" | "eventId" | "deliveryKey">;
          try {
            const delivery = await handle(event, {
              streamId: pageStream,
              isLive: () => this.isEventLive(pageStream, event.id),
            });
            result = { outcome: delivery?.outcome ?? "delivered" };
          } catch (error) {
            // Desktop itself unreachable: nothing can be reported; retry the page.
            if (signal.aborted || error instanceof DesktopControlUnavailableError) throw error;
            result = failureResult(error);
          }
          await this.reportEventResult({
            streamId: pageStream,
            eventId: event.id,
            ...(event.deliveryKey ? { deliveryKey: event.deliveryKey } : {}),
            ...result,
          });
          const nextCursor = Math.max(cursor, event.id);
          if (options.checkpointPath) {
            await writeEventCheckpoint(options.checkpointPath, {
              version: 1,
              streamId,
              cursor: nextCursor,
            });
          }
          // Advance the acknowledgement cursor only after its durable
          // checkpoint succeeds. Otherwise a failed checkpoint write followed
          // by another poll could make Desktop prune an event this process
          // cannot prove it consumed across a restart.
          cursor = nextCursor;
        }
        cursor = Math.max(cursor, page.cursor);
        if (recovering) {
          recovering = false;
          options.onRecovered?.();
        }
        retryMs = options.retryBaseMs ?? 1_000;
      } catch (error) {
        if (signal.aborted) return;
        if (!loaded && !options.retryCheckpointRead) throw error;
        recovering = true;
        options.onError?.(
          loaded
            ? error
            : new Error(`请修复通知进度文件，恢复后将自动继续：${options.checkpointPath}`, { cause: error }),
        );
        await raceAbort(this.sleepFn(retryMs), signal);
        retryMs = Math.min(retryMaxMs, retryMs * 2);
      }
    }
  }

  private async ensureDesktopAvailable(): Promise<void> {
    try {
      await this.status();
      return;
    } catch (error) {
      if (!(error instanceof DesktopControlUnavailableError)) throw error;
    }

    if (!this.config.autoLaunch || !this.config.command) {
      throw new DesktopControlUnavailableError("桌面端未在线，且自动唤起已关闭");
    }

    try {
      const child = this.spawnFn(this.config.command, this.config.args, {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } catch (error) {
      throw new DesktopControlUnavailableError(
        `无法唤起桌面端：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const deadline = Date.now() + this.config.startupTimeoutMs;
    while (Date.now() < deadline) {
      await this.sleepFn(500);
      try {
        await this.status();
        return;
      } catch (error) {
        if (!(error instanceof DesktopControlUnavailableError)) throw error;
      }
    }
    throw new DesktopControlUnavailableError("已唤起桌面端，但本地控制面未在超时前就绪");
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    timeoutMs: number,
    payload?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    let descriptor: DesktopControlDescriptor;
    try {
      descriptor = parseDescriptor(await this.readDescriptorFn());
    } catch (error) {
      if (error instanceof DesktopControlUnavailableError) throw error;
      throw new DesktopControlUnavailableError(
        `无法读取桌面端控制信息：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const controller = new AbortController();
    const abortRequest = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abortRequest, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchFn(`${descriptor.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${descriptor.token}`,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: controller.signal,
      });
      // Keep the deadline and caller cancellation active until the body has
      // arrived too. A dropped body is an ambiguous delivery, so the durable
      // inbox must retry the same message rather than acknowledge an error.
      const body = await response.json();
      if (!response.ok) {
        if (response.status === 503 || response.status === 502 || response.status === 504) {
          throw new DesktopControlUnavailableError(
            typeof body?.message === "string" ? body.message : "桌面端暂时不可用，消息将重试",
          );
        }
        throw new DesktopControlOperationError(
          typeof body?.message === "string"
            ? body.message
            : `桌面端操作失败（HTTP ${response.status}）`,
        );
      }
      return body as T;
    } catch (error) {
      if (
        error instanceof DesktopControlOperationError ||
        error instanceof DesktopControlUnavailableError
      ) {
        throw error;
      }
      throw new DesktopControlUnavailableError(
        `无法连接桌面端：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortRequest);
    }
  }
}

export function parseDescriptor(raw: string): DesktopControlDescriptor {
  let parsed: Partial<DesktopControlDescriptor>;
  try {
    parsed = JSON.parse(raw) as Partial<DesktopControlDescriptor>;
  } catch {
    throw new DesktopControlUnavailableError("桌面端控制信息不是有效 JSON");
  }
  if (
    parsed.version !== DESKTOP_CONTROL_PROTOCOL_VERSION ||
    typeof parsed.pid !== "number" ||
    typeof parsed.baseUrl !== "string" ||
    typeof parsed.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(parsed.token) ||
    typeof parsed.startedAt !== "number"
  ) {
    throw new DesktopControlUnavailableError("桌面端控制协议版本或字段无效");
  }

  const url = new URL(parsed.baseUrl);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new DesktopControlUnavailableError("桌面端控制地址必须是 127.0.0.1 loopback HTTP");
  }
  return parsed as DesktopControlDescriptor;
}

async function readSecureDescriptor(path: string): Promise<string> {
  return readOwnerOnlyFile(path, MAX_DESKTOP_CONTROL_DESCRIPTOR_BYTES, "桌面端控制信息");
}

async function readEventCheckpoint(path: string): Promise<DesktopEventCheckpoint | undefined> {
  try {
    const raw = await readOwnerOnlyFile(
      path,
      MAX_DESKTOP_EVENT_CHECKPOINT_BYTES,
      "Desktop event checkpoint",
    );
    const parsed = JSON.parse(raw) as Partial<DesktopEventCheckpoint>;
    if (
      parsed.version !== 1 ||
      typeof parsed.streamId !== "string" ||
      !/^[a-f0-9]{32}$/.test(parsed.streamId) ||
      !Number.isSafeInteger(parsed.cursor) ||
      (parsed.cursor ?? -1) < 0
    ) {
      throw new Error(`Invalid Desktop event checkpoint: ${path}`);
    }
    return parsed as DesktopEventCheckpoint;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeEventCheckpoint(
  path: string,
  checkpoint: DesktopEventCheckpoint,
): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirInfo = await lstat(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`Desktop event checkpoint parent is not a regular directory: ${dir}`);
  }
  await chmod(dir, 0o700).catch(() => undefined);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(checkpoint)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
    await chmod(path, 0o600).catch(() => undefined);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readOwnerOnlyFile(path: string, maxBytes: number, label: string): Promise<string> {
  const pathInfo = await lstat(path);
  if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
    throw new Error(`${label} is not a regular file: ${path}`);
  }
  if (process.platform !== "win32" && (pathInfo.mode & 0o077) !== 0) {
    throw new Error(`${label} permissions must be 0600: ${path}`);
  }
  if (pathInfo.size > maxBytes) throw new Error(`${label} is too large: ${path}`);

  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const openedInfo = await handle.stat();
    if (!openedInfo.isFile()) throw new Error(`${label} is not a regular file: ${path}`);
    if (process.platform !== "win32" && (openedInfo.mode & 0o077) !== 0) {
      throw new Error(`${label} permissions must be 0600: ${path}`);
    }
    if (openedInfo.size > maxBytes) throw new Error(`${label} is too large: ${path}`);
    const raw = await handle.readFile("utf-8");
    if (Buffer.byteLength(raw, "utf-8") > maxBytes) {
      throw new Error(`${label} is too large: ${path}`);
    }
    return raw;
  } finally {
    await handle.close();
  }
}
