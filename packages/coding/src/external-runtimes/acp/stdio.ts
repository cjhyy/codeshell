import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";

export interface AcpStdioTransport {
  /** Byte streams owned by this connection. stdout carries only ACP. */
  readable: Readable;
  writable: Writable;
  close(): Promise<void>;
}

interface AcpLaunch {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<NodeJS.ProcessEnv>;
}

/** Launch only an invocation already authorized by the Host, with its exact environment. */
export function spawnAcpStdio({ command, args, cwd, env }: AcpLaunch) {
  if (!isAbsolute(command) || !isAbsolute(cwd)) {
    throw new Error("ACP launch requires an absolute executable and working directory");
  }
  const child = spawn(command, [...args], {
    cwd,
    env: { ...env },
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  // Pipes can fail before a client attaches, or while an unused transport is closing.
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", () => {
      if (child.pid === undefined) {
        resolve({ code: null, signal: null });
        child.stdout.destroy(new Error("Could not launch the ACP agent"));
      }
    });
  });
  let closing: Promise<void> | undefined;
  return {
    readable: child.stdout,
    writable: child.stdin,
    exited,
    close() {
      return (closing ??= (async () => {
        try {
          child.stdin.end();
          if (await exitsWithin(exited, 250)) return;
          child.kill("SIGTERM");
          if (await exitsWithin(exited, 250)) return;
          child.kill("SIGKILL");
          if (!(await exitsWithin(exited, 1000))) throw new Error("ACP agent did not exit");
        } finally {
          child.stdin.destroy();
          child.stdout.destroy();
        }
      })());
    },
  } satisfies AcpStdioTransport & { exited: Promise<unknown> };
}

async function exitsWithin(exited: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function acpRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type RpcId = string | number | null;
function isRpcId(value: unknown): value is RpcId {
  return (
    value === null ||
    (typeof value === "string" && value.length <= 1024) ||
    Number.isSafeInteger(value)
  );
}

export class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type RpcReply = { result: unknown } | { error: AcpRpcError };
interface PendingRequest {
  finish(reply: RpcReply): void;
  reject(error: Error): void;
}

export interface PeerRequest {
  id: RpcId;
  signal: AbortSignal;
  reply(result: unknown): void;
}

interface RpcHandlers {
  onRequest?(method: string, params: unknown, request: PeerRequest): Promise<void>;
  onNotification?(method: string, params: unknown): void;
  onClosed?(error: Error): void;
}

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_PEER_REQUESTS = 16_384;
const MAX_PENDING_PEER_REQUESTS = 32;

export class AcpJsonRpcClient {
  private nextId = 1;
  private readonly requests = new Map<number, PendingRequest>();
  private readonly peerIds = new Set<RpcId>();
  private readonly peerRequests = new Map<RpcId, AbortController>();
  private closedError?: Error;
  private closing?: Promise<void>;

  constructor(
    private readonly transport: AcpStdioTransport,
    private readonly handlers: RpcHandlers = {},
  ) {
    transport.writable.on("error", this.onWriteError);
    void this.readFrames();
  }

  get isClosed(): boolean {
    return this.closedError !== undefined;
  }

  request(
    method: string,
    params: object,
    timeoutMs = 15_000,
    /** Runs at the wire boundary, before dispatching any following frame. */
    onReply?: (reply: RpcReply) => void,
  ): Promise<unknown> {
    if (this.closedError) throw this.closedError;
    const id = this.nextId++;
    const frame = this.encode({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new Error(`ACP ${method} timed out`)), timeoutMs);
      this.requests.set(id, {
        finish: (reply) => {
          clearTimeout(timer);
          try {
            onReply?.(reply);
            if ("error" in reply) reject(reply.error);
            else resolve(reply.result);
          } catch (error) {
            reject(error);
            this.stop(new Error("ACP response handler failed"));
          }
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.write(frame);
    });
  }

  notify(method: string, params: object): void {
    if (this.closedError) throw this.closedError;
    this.write(this.encode({ method, params }));
  }

  close(error = new Error("ACP connection closed")): Promise<void> {
    return this.stop(error);
  }

  private stop(error: Error): Promise<void> {
    if (this.closing) return this.closing;
    this.closedError = error;
    this.closing = Promise.resolve()
      .then(() => this.transport.close())
      .finally(() => this.transport.writable.off("error", this.onWriteError));
    // Connection failure may initiate cleanup without an awaiting caller.
    void this.closing.catch(() => {});
    for (const pending of this.requests.values()) pending.reject(error);
    this.requests.clear();
    for (const controller of this.peerRequests.values()) controller.abort();
    this.peerRequests.clear();
    this.peerIds.clear();
    try {
      this.handlers.onClosed?.(error);
    } catch {
      // An observer cannot prevent failing in-flight requests and closing stdio.
    }
    return this.closing;
  }

  private readonly onWriteError = () => {
    this.stop(new Error("ACP stdin failed"));
  };

  private encode(fields: object): string {
    const frame = JSON.stringify({ jsonrpc: "2.0", ...fields });
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error("ACP frame is too large");
    return frame + "\n";
  }

  private write(frame: string): void {
    if (this.isClosed) return;
    const { writable } = this.transport;
    if (writable.writableLength + Buffer.byteLength(frame) > 2 * MAX_FRAME_BYTES) {
      this.stop(new Error("ACP stdin queue is full"));
      return;
    }
    try {
      // The stream's error event is the asynchronous write-failure path.
      writable.write(frame);
    } catch {
      this.onWriteError();
    }
  }

  private async readFrames(): Promise<void> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pieces: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of this.transport.readable) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < data.length && !this.isClosed) {
          const newline = data.indexOf(10, offset);
          const end = newline === -1 ? data.length : newline;
          size += end - offset;
          if (size > MAX_FRAME_BYTES) throw new Error("ACP frame is too large");
          if (end > offset) pieces.push(data.subarray(offset, end));
          if (newline === -1) break;
          this.receive(JSON.parse(decoder.decode(Buffer.concat(pieces, size))));
          pieces = [];
          size = 0;
          offset = end + 1;
        }
        if (this.isClosed) return;
      }
      this.stop(new Error(size ? "ACP stdout ended mid-frame" : "ACP stdout ended"));
    } catch {
      this.stop(new Error("ACP stdout failed or carried an invalid frame"));
    }
  }

  private receive(value: unknown): void {
    const message = acpRecord(value);
    if (!message || message.jsonrpc !== "2.0") throw new Error("Invalid ACP envelope");
    const { method, params, id } = message;
    if (typeof method === "string" && method && !("result" in message || "error" in message)) {
      if ("id" in message) {
        if (!isRpcId(id)) throw new Error("Invalid ACP request ID");
        this.receivePeerRequest(id, method, params);
      } else if (method === "$/cancel_request") {
        const requestId = acpRecord(params)?.requestId;
        if (isRpcId(requestId)) this.peerRequests.get(requestId)?.abort();
      } else {
        this.handlers.onNotification?.(method, params);
      }
      return;
    }

    if ("method" in message || !isRpcId(id) || "result" in message === "error" in message) {
      throw new Error("Invalid ACP response");
    }
    let reply: RpcReply;
    if ("error" in message) {
      const rpcError = acpRecord(message.error);
      if (
        typeof rpcError?.code !== "number" ||
        !Number.isSafeInteger(rpcError.code) ||
        typeof rpcError.message !== "string"
      )
        throw new Error("Invalid ACP RPC error");
      reply = { error: new AcpRpcError(rpcError.code, rpcError.message) };
    } else {
      reply = { result: message.result };
    }
    if (typeof id !== "number") return;
    const pending = this.requests.get(id);
    if (!pending) return;
    this.requests.delete(id);
    pending.finish(reply);
  }

  private receivePeerRequest(id: RpcId, method: string, params: unknown): void {
    if (this.peerIds.has(id)) return;
    if (
      this.peerIds.size >= MAX_PEER_REQUESTS ||
      this.peerRequests.size >= MAX_PENDING_PEER_REQUESTS
    ) {
      this.stop(new Error("ACP peer request limit exceeded"));
      return;
    }
    this.peerIds.add(id);
    const controller = new AbortController();
    this.peerRequests.set(id, controller);
    void this.respond(id, method, params, controller);
  }

  private async respond(
    id: RpcId,
    method: string,
    params: unknown,
    controller: AbortController,
  ): Promise<void> {
    let replied = false;
    const send = (fields: object) => {
      if (replied || this.isClosed) return;
      replied = true;
      this.peerRequests.delete(id);
      try {
        this.write(this.encode({ id, ...fields }));
      } catch {
        this.stop(new Error("ACP client could not encode its response"));
      }
    };
    try {
      if (!this.handlers.onRequest) throw new AcpRpcError(-32601, "Method not supported");
      await this.handlers.onRequest(method, params, {
        id,
        signal: controller.signal,
        reply: (result) => send({ result: result ?? null }),
      });
      if (!replied && !this.isClosed) throw new Error("ACP handler completed without a response");
    } catch (error) {
      send({
        error:
          error instanceof AcpRpcError
            ? { code: error.code, message: error.message }
            : { code: -32603, message: "Client request failed" },
      });
    }
  }
}
