/**
 * Worker-side owner of one native plugin process: start, handshake, calls
 * with deadlines, liveness, shutdown and the on-disk record that lets the
 * next worker find a process this one failed to stop.
 *
 * Nothing here interprets a plugin's results; that is the module adapter's
 * job. This class only moves messages and decides when a process is dead.
 */

import { execFile, fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  type WriteStream,
} from "node:fs";
import { dirname, join } from "node:path";
import { finished } from "node:stream";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../utils/file-mutex.js";
import { buildSandboxEnv, groupAlive, killProcessGroup } from "../runtime/spawn-common.js";
import {
  nativePluginCoreCapabilityGranted,
  nativePluginHostCapabilityGranted,
} from "../plugins/native/approval.js";
import { isNativePanelCapability } from "../plugins/native/panel-capabilities.js";
import {
  callPluginBoundTool,
  MAX_PLUGIN_NESTED_TOOL_DEPTH,
  parsePluginModelInput,
  parsePluginSessionInjection,
  readPluginSessions,
  type PluginBoundTool,
} from "./core-services.js";
import type { PluginHostAuthority } from "./host-authority.js";
import { preparePluginAutomationCall } from "./automation-host-action.js";
import { callPluginPanelHost } from "./panel-host-action.js";
import {
  approvePluginExternalAction,
  type PluginInvocationHostContext,
} from "./external-host-action.js";
import {
  EFFECT_CLEANUP_MS,
  fitsPluginMessage,
  PING_TIMEOUT_MS,
  PLUGIN_PROTOCOL_VERSION,
  SETUP_TIMEOUT_MS,
  type NativeDeclarations,
  type PluginInvocationKind,
  type PluginHostCapability,
  type PluginCoreCapability,
  type PluginToWorkerMessage,
  type WorkerToPluginMessage,
} from "./protocol.js";

/** Calls beyond this many wait their turn instead of piling onto the process. */
export const MAX_IN_FLIGHT_CALLS = 16;
const MAX_QUEUED_CALLS = 256;
const MAX_MODEL_CALLS_PER_MINUTE = 6;
const MAX_LOG_BYTES = 1024 * 1024;
const STOP_GRACE_MS = 2_000;
/** How long the log waits for output still in the pipes after the process left. */
const LOG_DRAIN_MS = STOP_GRACE_MS;
const PROCESS_MARKER = "--codeshell-plugin-process=";

export type PluginCallErrorCode =
  | "TIMEOUT"
  | "CANCELLED"
  | "PLUGIN_UNAVAILABLE"
  | "BUSY"
  | "MESSAGE_TOO_LARGE"
  | "HANDLER_ERROR"
  | (string & {});

export class PluginCallError extends Error {
  constructor(
    readonly code: PluginCallErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PluginCallError";
  }
}

export interface PluginProcessSpec {
  moduleId: string;
  plugin: string;
  installKey: string;
  /** The verified, read-only snapshot the entry is imported from. */
  root: string;
  main: string;
  dataDir: string;
  logFile: string;
  /** Directory holding one record per live plugin process. */
  pidDir: string;
  apiVersion: number;
  hostKind: string;
  hostGrant?: { digest: string; capabilities: PluginHostCapability[] };
  coreGrant?: { digest: string; capabilities: PluginCoreCapability[] };
}

/**
 * Why a process is gone. Only `crashed` and `unresponsive` count against the
 * plugin: the other two are decisions this side made.
 */
export type PluginExitReason = "requested" | "setup" | "unresponsive" | "crashed";

export interface PluginProcessOptions {
  callHost?: PluginHostAuthority;
  /** Foreground plugin-author host only. Receives the same lines as the plugin log. */
  developmentLog?: (line: string) => void;
  /** Overridable for tests; defaults to the compiled entry next to this file. */
  entry?: string;
  setupTimeoutMs?: number;
  pingTimeoutMs?: number;
  onExit?(info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    reason: PluginExitReason;
  }): void;
}

export interface PluginProcessStats {
  pid?: number;
  startedAt?: number;
  calls: number;
  failures: number;
  timeouts: number;
  lastError?: string;
  lastErrorAt?: number;
}

interface PendingCall {
  id: number;
  message: Extract<WorkerToPluginMessage, { t: "invoke" }>;
  resolve(value: unknown): void;
  reject(error: PluginCallError): void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  sent: boolean;
  hostContext?: PluginInvocationHostContext;
  hostLifetime?: AbortController;
  sessionActionPending?: boolean;
  coreActionPending?: boolean;
  allowEvent?: () => boolean;
}

export interface PluginInvokeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  hostContext?: PluginInvocationHostContext;
  /** Revalidate before sending Session data, including after queueing. */
  allowEvent?: () => boolean;
}

function defaultEntry(): string {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return fileURLToPath(new URL(`./child-main${extension}`, import.meta.url));
}

let nextCallId = 0;

export class PluginProcess {
  private child: ChildProcess | undefined;
  private starting: Promise<NativeDeclarations> | undefined;
  private ready = false;
  private exitReason: Exclude<PluginExitReason, "crashed"> | undefined;
  private readonly calls = new Map<number, PendingCall>();
  private readonly queue: PendingCall[] = [];
  private active = 0;
  private pingTimer: ReturnType<typeof setTimeout> | undefined;
  private pingId = 0;
  private lastCapabilityCallId = 0;
  private activeCoreCalls = 0;
  private modelCalls: number[] = [];
  private backgroundRunning = false;
  private log: WriteStream | undefined;
  private logBytes = 0;
  private pidFile: string | undefined;
  private exited: Promise<void> = Promise.resolve();
  /** Settles once the log holds everything the process wrote and is on disk. */
  private logClosed: Promise<void> = Promise.resolve();
  private resolveLogClosed: (() => void) | undefined;
  /** Waiting for the plugin to confirm its background logic stopped. */
  private readonly backgroundStops = new Set<() => void>();
  readonly stats: PluginProcessStats = { calls: 0, failures: 0, timeouts: 0 };

  constructor(
    readonly spec: PluginProcessSpec,
    private readonly options: PluginProcessOptions = {},
  ) {}

  /** Set up and still alive; it may already be on its way out. */
  get isReady(): boolean {
    return this.ready;
  }

  /** Set up and not being stopped: new calls can go here. */
  get accepting(): boolean {
    return this.ready && !this.exitReason;
  }

  /** Settles once the process has exited; at once if it never started. */
  whenExited(): Promise<void> {
    return this.exited;
  }

  get inFlight(): number {
    return this.calls.size;
  }

  /** Start the process and run the plugin's `setup`. Resolves with what it registered. */
  start(): Promise<NativeDeclarations> {
    if (this.starting) return this.starting;
    this.starting = this.launch();
    return this.starting;
  }

  private launch(): Promise<NativeDeclarations> {
    const { spec } = this;
    mkdirSync(spec.dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(spec.logFile), { recursive: true, mode: 0o700 });
    mkdirSync(spec.pidDir, { recursive: true, mode: 0o700 });
    const token = randomUUID();
    const child = fork(this.options.entry ?? defaultEntry(), [`${PROCESS_MARKER}${token}`], {
      execPath: process.execPath,
      execArgv: [
        ...(process.versions.bun ? ["--smol"] : ["--max-old-space-size=256"]),
        ...(this.options.developmentLog ? ["--inspect=127.0.0.1:0"] : []),
      ],
      cwd: spec.dataDir,
      env: {
        ...buildSandboxEnv(),
        // Without this an Electron binary starts as a second application.
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        CODESHELL_PLUGIN_ROOT: spec.root,
        CODESHELL_PLUGIN_DATA: spec.dataDir,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      // Its own process group, so everything it starts can be stopped with it.
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.stats.pid = child.pid;
    this.stats.startedAt = Date.now();
    this.openLog();
    this.writeLog("info", `started pid ${child.pid} from ${spec.root}`);
    if (child.pid !== undefined) {
      this.pidFile = join(spec.pidDir, `${child.pid}-${token}.json`);
      try {
        writeFileAtomic(
          this.pidFile,
          JSON.stringify({
            pid: child.pid,
            token,
            moduleId: spec.moduleId,
            owner: process.pid,
            startedAt: Date.now(),
          }),
          0o600,
        );
      } catch {
        this.pidFile = undefined;
      }
    }
    child.stdout?.on("data", (chunk: Buffer) => this.writeLog("stdout", chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => this.writeLog("stderr", chunk.toString("utf8")));
    // Disconnecting a fork's IPC channel can suppress ChildProcess "close"
    // after its exit. The plugin log depends only on stdout and stderr draining.
    const pipes = [child.stdout, child.stderr].filter((pipe) => pipe !== null);
    let remainingPipes = pipes.length;
    let afterPipesClose: (() => void) | undefined;
    for (const pipe of pipes) {
      finished(pipe, { readable: true, writable: false }, () => {
        if (--remainingPipes === 0) afterPipesClose?.();
      });
    }
    this.exited = new Promise<void>((resolve) => {
      child.once("exit", (code, signal) => {
        this.onExit(child, code, signal);
        resolve();
        // What the plugin wrote just before it left can still be in its pipes,
        // and something it started may hold them open: close the log once they
        // are drained, or after the same grace its process group gets.
        const closeLog = () => {
          clearTimeout(timer);
          this.closeLog(code, signal);
        };
        const timer = setTimeout(closeLog, LOG_DRAIN_MS);
        if (remainingPipes === 0) closeLog();
        else afterPipesClose = closeLog;
      });
    });

    return new Promise<NativeDeclarations>((resolve, reject) => {
      const fail = (message: string) => {
        clearTimeout(timer);
        this.stats.lastError = message;
        this.stats.lastErrorAt = Date.now();
        this.kill("setup");
        reject(new PluginCallError("PLUGIN_UNAVAILABLE", message));
      };
      const timer = setTimeout(
        () => fail("the plugin did not finish setup in time"),
        this.options.setupTimeoutMs ?? SETUP_TIMEOUT_MS,
      );
      child.once("error", (error) => fail(`the plugin process could not start: ${error.message}`));
      child.once("exit", () => fail("the plugin process exited during setup"));
      child.on("message", (raw: PluginToWorkerMessage) => {
        if (this.child !== child || !raw || typeof raw !== "object") return;
        if (raw.t === "ready" && !this.ready) {
          clearTimeout(timer);
          this.ready = true;
          resolve(raw.declarations);
        } else if (raw.t === "failed" && !this.ready) {
          fail(`setup failed: ${String(raw.error).slice(0, 2_000)}`);
        } else {
          this.onMessage(raw);
        }
      });
      this.post({
        t: "init",
        protocol: PLUGIN_PROTOCOL_VERSION,
        apiVersion: spec.apiVersion,
        plugin: {
          name: spec.plugin,
          installKey: spec.installKey,
          root: spec.root,
          main: spec.main,
          dataDir: spec.dataDir,
        },
        host: { kind: spec.hostKind, capabilities: this.availableHostCapabilities() },
        coreCapabilities: this.availableCoreCapabilities(),
      });
    });
  }

  /** Call one registered handler. Rejects with a PluginCallError; never throws synchronously. */
  invoke(
    kind: PluginInvocationKind,
    name: string,
    payload: unknown,
    options: PluginInvokeOptions,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.ready || this.exitReason) {
        return reject(
          new PluginCallError("PLUGIN_UNAVAILABLE", "the plugin process is not running"),
        );
      }
      if (options.signal?.aborted) {
        return reject(new PluginCallError("CANCELLED", "the call was cancelled"));
      }
      const id = ++nextCallId;
      const message = { t: "invoke" as const, id, kind, name, payload };
      if (!fitsPluginMessage(message)) {
        return reject(
          new PluginCallError("MESSAGE_TOO_LARGE", "the call does not fit in one message"),
        );
      }
      if (this.queue.length >= MAX_QUEUED_CALLS) {
        return reject(new PluginCallError("BUSY", "too many calls are waiting for this plugin"));
      }
      const call: PendingCall = {
        id,
        message,
        resolve,
        reject,
        sent: false,
        signal: options.signal,
        hostContext: options.hostContext,
        allowEvent: options.allowEvent,
        hostLifetime: options.hostContext ? new AbortController() : undefined,
        // The deadline covers the wait for a free slot too: what the caller
        // experiences is the time until an answer, wherever it was spent.
        timer: setTimeout(() => this.onTimeout(call), options.timeoutMs),
      };
      if (options.signal) {
        call.onAbort = () => {
          this.cancel(call);
          this.settle(call, new PluginCallError("CANCELLED", "the call was cancelled"));
        };
        options.signal.addEventListener("abort", call.onAbort, { once: true });
      }
      this.calls.set(id, call);
      this.stats.calls += 1;
      this.queue.push(call);
      this.pump();
    });
  }

  /** Start or stop the plugin's background effects. */
  setBackground(run: boolean): void {
    if (!run) void this.stopBackground();
    else if (this.ready) {
      this.backgroundRunning = true;
      this.post({
        t: "background",
        run,
        capabilities: this.availableHostCapabilities(),
        coreCapabilities: this.availableCoreCapabilities(),
      });
    }
  }

  /**
   * Stop the plugin's background effects while the process keeps serving.
   * If cleanup times out, wait for the old process to exit before the next
   * generation starts its effects.
   */
  stopBackground(timeoutMs = EFFECT_CLEANUP_MS): Promise<void> {
    this.backgroundRunning = false;
    if (!this.ready || this.exitReason || !this.child?.connected) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.backgroundStops.delete(done);
        resolve();
      };
      const timer = setTimeout(() => {
        this.backgroundStops.delete(done);
        void this.stop().then(resolve);
      }, timeoutMs);
      this.backgroundStops.add(done);
      this.post({ t: "background", run: false });
    });
  }

  /**
   * Stop the process. It is first asked to leave by closing the channel; one
   * that does not is killed together with everything it started.
   */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child || this.exitReason) {
      await this.exited;
      return this.logClosed;
    }
    this.exitReason = "requested";
    try {
      if (child.connected) child.disconnect();
    } catch {
      /* already closed */
    }
    const timer = setTimeout(() => this.kill("requested"), STOP_GRACE_MS);
    await this.exited;
    clearTimeout(timer);
    // Its log is complete once stop returns, also when the worker exits next.
    await this.logClosed;
  }

  /**
   * Stop once the calls already in flight have been answered. Used when a
   * newer process has taken over: nothing new arrives here, and what is
   * running gets to finish instead of failing because of an update.
   */
  async retire(graceMs = 30_000): Promise<void> {
    const deadline = Date.now() + graceMs;
    while (this.ready && this.calls.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await this.stop();
  }

  /** Kill the process group now, along with everything the plugin started. */
  kill(reason: Exclude<PluginExitReason, "crashed"> = "requested"): void {
    const child = this.child;
    if (!child) return;
    this.exitReason ??= reason;
    if (child.pid !== undefined) void killProcessGroup(child.pid, { graceMs: 0 });
    else child.kill("SIGKILL");
  }

  private pump(): void {
    while (this.queue.length > 0) {
      // A plugin awaiting a nested execution can also receive that execution's
      // hooks. Reserve bounded slots for those callbacks and nested tools; a
      // call blocked on its own nested tool lends its slot to that descendant.
      const index = this.active < MAX_IN_FLIGHT_CALLS ? 0 : this.nestedQueueIndex();
      if (index < 0) return;
      const [call] = this.queue.splice(index, 1);
      if (!this.calls.has(call.id)) continue;
      if (call.message.kind === "event" && !call.allowEvent?.()) {
        this.settle(call, new PluginCallError("PERMISSION_DENIED", "session event is unavailable"));
        continue;
      }
      call.sent = true;
      this.active += 1;
      this.post({
        ...call.message,
        capabilities: this.availableHostCapabilities(),
        coreCapabilities: this.availableCoreCapabilities(),
      });
    }
  }

  private nestedQueueIndex(): number {
    const running = this.active - this.activeCoreCalls;
    if (running >= MAX_IN_FLIGHT_CALLS + MAX_PLUGIN_NESTED_TOOL_DEPTH + 1) return -1;
    return this.queue.findIndex(
      (call) =>
        this.calls.has(call.id) &&
        ((call.hostContext?.boundTool?.chain.length ?? 0) > 1 ||
          (this.activeCoreCalls > 0 && call.message.kind === "hook")),
    );
  }

  private post(message: WorkerToPluginMessage): void {
    const child = this.child;
    if (!child?.connected) return;
    try {
      child.send(message, () => {
        /* delivery errors surface as the channel closing */
      });
    } catch {
      /* the exit handler settles whatever was waiting */
    }
  }

  private availableHostCapabilities(): PluginHostCapability[] {
    const { installKey, hostGrant } = this.spec;
    if (!hostGrant) return [];
    return hostGrant.capabilities.filter(
      (capability) =>
        (this.options.callHost || isNativePanelCapability(capability)) &&
        nativePluginHostCapabilityGranted(installKey, hostGrant.digest, capability),
    );
  }

  private availableCoreCapabilities(): PluginCoreCapability[] {
    const { installKey, coreGrant } = this.spec;
    return (
      coreGrant?.capabilities.filter((capability) =>
        nativePluginCoreCapabilityGranted(installKey, coreGrant.digest, capability),
      ) ?? []
    );
  }

  private async handleHostCall(raw: Extract<PluginToWorkerMessage, { t: "host-call" }>) {
    const { installKey, hostGrant } = this.spec;
    const host = this.options.callHost;
    let error: string | undefined;
    let result: unknown;
    try {
      if (
        !hostGrant ||
        !this.accepting ||
        !this.availableHostCapabilities().includes(raw.capability)
      )
        throw new Error("PERMISSION_DENIED");
      if (!fitsPluginMessage(raw.input)) throw new Error("INVALID_ARGUMENT");
      const call = this.calls.get(raw.invocationId ?? 0);
      if (call?.message.kind === "event") throw new Error("PERMISSION_DENIED");
      const { digest } = hostGrant;
      if (host && raw.capability === "notifications" && raw.method === "send") {
        if (!(raw.invocationId === undefined ? this.backgroundRunning : call?.sent))
          throw new Error("PERMISSION_DENIED");
        await host({
          installKey,
          digest,
          capability: "notifications",
          method: "send",
          input: raw.input,
        });
      } else if (raw.capability !== "notifications") {
        const context = call?.hostContext;
        const lifetime = call?.hostLifetime;
        if (!call?.sent || !context || !lifetime) throw new Error("SESSION_REQUIRED");
        if (call.sessionActionPending) throw new Error("RATE_LIMITED");
        call.sessionActionPending = true;
        try {
          const capability = raw.capability;
          const currentContext = {
            ...context,
            assertCurrent: () => {
              if (!this.accepting || !this.availableHostCapabilities().includes(capability))
                throw new Error("PERMISSION_DENIED");
              context.assertCurrent();
            },
          };
          if (isNativePanelCapability(capability)) {
            if (call.message.kind !== "tool") throw new Error("SESSION_REQUIRED");
            result = await callPluginPanelHost(
              installKey,
              digest,
              capability,
              raw.method,
              raw.input,
              currentContext,
              lifetime.signal,
            );
          } else if (host && (capability === "external" || capability === "automations")) {
            const prepare =
              capability === "external" ? approvePluginExternalAction : preparePluginAutomationCall;
            const action = await prepare(
              installKey,
              digest,
              raw.method,
              raw.input,
              currentContext,
              lifetime.signal,
            );
            const value = await host(
              action,
              capability === "automations" ? lifetime.signal : undefined,
            );
            if (capability === "automations") result = value;
          } else {
            throw new Error("NOT_SUPPORTED");
          }
          if (!fitsPluginMessage(result)) throw new Error("OPERATION_FAILED");
        } finally {
          call.sessionActionPending = false;
        }
      } else {
        throw new Error("NOT_SUPPORTED");
      }
    } catch (failure) {
      error =
        failure instanceof Error && /^[A-Z_]{3,25}$/.test(failure.message)
          ? failure.message
          : "OPERATION_FAILED";
    }
    this.post({ t: "host-call-result", id: raw.id, ...(error ? { error } : { result }) });
  }

  private async handleCoreCall(raw: Extract<PluginToWorkerMessage, { t: "core-call" }>) {
    const call = this.calls.get(raw.invocationId ?? 0);
    const context = call?.hostContext;
    const parent = context?.boundTool;
    const lifetime = call?.hostLifetime;
    const check = () => {
      if (!this.accepting || !this.availableCoreCapabilities().includes(raw.capability))
        throw new Error("PERMISSION_DENIED");
      context?.assertCurrent();
    };
    try {
      check();
      if (!call?.sent || call.message.kind !== "tool" || !parent || !lifetime)
        throw new Error("SESSION_REQUIRED");
      if (call.coreActionPending) throw new Error("RATE_LIMITED");
      call.coreActionPending = true;
      try {
        let result: unknown;
        switch (raw.capability) {
          case "llm":
            result = await this.completeModel(
              parent.completeModel,
              raw.input,
              check,
              lifetime.signal,
            );
            break;
          case "sessions.read":
            if (lifetime.signal.aborted) throw new Error("CANCELLED");
            result = readPluginSessions(parent.sessions, raw.input);
            check();
            break;
          case "session.inject": {
            const request = parsePluginSessionInjection(raw.input);
            if (!parent.injectSession) throw new Error("SESSION_REQUIRED");
            if (parent.readOnly) throw new Error("PERMISSION_DENIED");
            const crossSession =
              request.sessionId !== undefined && request.sessionId !== context.session.sessionId;
            const checkInjection = () => {
              check();
              if (crossSession && !this.availableCoreCapabilities().includes("sessions.read"))
                throw new Error("PERMISSION_DENIED");
            };
            checkInjection();
            result = await parent.injectSession(
              { id: this.spec.moduleId, name: this.spec.plugin },
              request,
              lifetime.signal,
              checkInjection,
            );
            break;
          }
          case "tools.call":
            result = await this.callNestedTool(
              parent,
              raw.input,
              check,
              lifetime.signal,
              `Native plugin ${this.spec.plugin} · via ${parent.chain.at(-1)}`,
            );
            break;
        }
        this.post({ t: "core-call-result", id: raw.id, result });
      } finally {
        call.coreActionPending = false;
      }
    } catch (error) {
      const code =
        error instanceof Error && /^[A-Z_]{3,25}$/.test(error.message)
          ? error.message
          : "OPERATION_FAILED";
      this.post({ t: "core-call-result", id: raw.id, error: code });
    }
  }

  private async callNestedTool(...args: Parameters<typeof callPluginBoundTool>) {
    this.activeCoreCalls++;
    try {
      return await callPluginBoundTool(...args);
    } finally {
      this.activeCoreCalls--;
    }
  }

  private async completeModel(
    complete: PluginBoundTool["completeModel"],
    input: unknown,
    assertCurrent: () => void,
    signal: AbortSignal,
  ) {
    if (!complete) throw new Error("SESSION_REQUIRED");
    const request = parsePluginModelInput(input);
    const now = performance.now();
    this.modelCalls = this.modelCalls.filter((started) => now - started < 60_000);
    if (this.modelCalls.length >= MAX_MODEL_CALLS_PER_MINUTE) throw new Error("RATE_LIMITED");
    if (signal.aborted) throw new Error("CANCELLED");
    assertCurrent();
    this.modelCalls.push(now);
    const result = await complete(this.spec.moduleId, request, signal);
    if (signal.aborted) throw new Error("CANCELLED");
    assertCurrent();
    if (!fitsPluginMessage(result)) throw new Error("RESULT_TOO_LARGE");
    return result;
  }

  private onMessage(raw: PluginToWorkerMessage): void {
    if (raw.t === "host-call" || raw.t === "core-call") {
      if (!Number.isSafeInteger(raw.id) || raw.id <= this.lastCapabilityCallId) return;
      this.lastCapabilityCallId = raw.id;
      if (raw.t === "host-call") void this.handleHostCall(raw);
      else void this.handleCoreCall(raw);
    } else if (raw.t === "result") {
      const call = this.calls.get(raw.id);
      if (!call) return;
      if (raw.ok) this.settle(call, undefined, raw.value);
      else {
        this.settle(
          call,
          new PluginCallError(
            String(raw.error?.code ?? "HANDLER_ERROR"),
            String(raw.error?.message ?? "the plugin reported an error"),
          ),
        );
      }
    } else if (raw.t === "pong") {
      if (raw.id === this.pingId) {
        clearTimeout(this.pingTimer);
        this.pingTimer = undefined;
      }
    } else if (raw.t === "log") {
      this.writeLog(String(raw.level), String(raw.message));
    } else if (raw.t === "background-stopped") {
      for (const done of [...this.backgroundStops]) done();
    }
  }

  private cancel(call: PendingCall): void {
    if (call.sent) this.post({ t: "cancel", id: call.id });
  }

  private onTimeout(call: PendingCall): void {
    if (!this.calls.has(call.id)) return;
    this.stats.timeouts += 1;
    this.cancel(call);
    const wasSent = call.sent;
    this.settle(call, new PluginCallError("TIMEOUT", "the plugin did not answer in time"));
    // A handler that is merely slow still answers a ping; one stuck in a
    // synchronous loop cannot, and no cancel will ever reach it.
    if (wasSent && !this.pingTimer && this.ready && !this.exitReason) {
      const id = ++this.pingId;
      this.post({
        t: "ping",
        id,
        capabilities: this.availableHostCapabilities(),
        coreCapabilities: this.availableCoreCapabilities(),
      });
      this.pingTimer = setTimeout(() => {
        this.pingTimer = undefined;
        this.writeLog("error", "no answer to a liveness check; killing the process");
        this.kill("unresponsive");
      }, this.options.pingTimeoutMs ?? PING_TIMEOUT_MS);
    }
  }

  private settle(call: PendingCall, error?: PluginCallError, value?: unknown): void {
    if (!this.calls.delete(call.id)) return;
    call.hostLifetime?.abort();
    clearTimeout(call.timer);
    if (call.onAbort) call.signal?.removeEventListener("abort", call.onAbort);
    if (call.sent) this.active -= 1;
    if (error) {
      this.stats.failures += 1;
      this.stats.lastError = `${error.code}: ${error.message}`;
      this.stats.lastErrorAt = Date.now();
      call.reject(error);
    } else {
      call.resolve(value);
    }
    this.pump();
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    const reason = this.exitReason ?? "crashed";
    this.child = undefined;
    this.ready = false;
    clearTimeout(this.pingTimer);
    this.pingTimer = undefined;
    for (const call of [...this.calls.values()]) {
      this.settle(call, new PluginCallError("PLUGIN_UNAVAILABLE", "the plugin process exited"));
    }
    this.queue.length = 0;
    this.active = 0;
    for (const done of [...this.backgroundStops]) done();
    // What the plugin started is in its process group and goes with it,
    // however the plugin itself left. A group that is already empty is
    // left alone; while it has members its id cannot be reused.
    if (child.pid !== undefined && process.platform !== "win32") {
      void killProcessGroup(child.pid, { graceMs: STOP_GRACE_MS });
    }
    if (this.pidFile) rmSync(this.pidFile, { force: true });
    this.options.onExit?.({ code, signal, reason });
  }

  private openLog(): void {
    try {
      this.logBytes = statSync(this.spec.logFile).size;
    } catch {
      this.logBytes = 0;
    }
    this.logClosed = new Promise<void>((resolve) => (this.resolveLogClosed = resolve));
    this.log = createWriteStream(this.spec.logFile, { flags: "a", mode: 0o600 });
    this.log.on("error", () => {
      this.log = undefined;
    });
  }

  /** The last line of a process's log; settles `logClosed` once it is on disk. */
  private closeLog(code: number | null, signal: NodeJS.Signals | null): void {
    const done = this.resolveLogClosed;
    if (!done) return;
    this.resolveLogClosed = undefined;
    this.writeLog("info", `exited code=${code} signal=${signal}`);
    const stream = this.log;
    this.log = undefined;
    if (!stream) return done();
    finished(stream, () => done());
    stream.end();
  }

  private writeLog(level: string, text: string): void {
    const line = `${new Date().toISOString()} [${level}] ${text.replace(/\s+$/, "")}\n`;
    this.options.developmentLog?.(line);
    if (!this.log) return;
    this.logBytes += Buffer.byteLength(line);
    if (this.logBytes > MAX_LOG_BYTES) {
      // Keep one previous file; a chatty plugin must not fill the disk.
      this.log.end();
      try {
        renameSync(this.spec.logFile, `${this.spec.logFile}.1`);
      } catch {
        /* keep appending to the same file */
      }
      this.logBytes = Buffer.byteLength(line);
      this.log = createWriteStream(this.spec.logFile, { flags: "a", mode: 0o600 });
      this.log.on("error", () => {
        this.log = undefined;
      });
    }
    this.log.write(line);
  }
}

function queryProcess(executable: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      { encoding: "utf8", timeout, windowsHide: true },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    child.stdin?.end();
  });
}

async function processInfo(pid: number): Promise<{ parent: number; command: string } | undefined> {
  try {
    if (process.platform === "win32") {
      const modernShell = join(
        process.env.ProgramFiles ?? "C:\\Program Files",
        "PowerShell",
        "7",
        "pwsh.exe",
      );
      const shell = existsSync(modernShell)
        ? modernShell
        : join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          );
      const stdout = await queryProcess(
        shell,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Property ParentProcessId,CommandLine -Filter 'ProcessId = ${pid}' -ErrorAction Stop | Select-Object ParentProcessId,CommandLine | ConvertTo-Json -Compress`,
        ],
        8_000,
      );
      const row = JSON.parse(stdout);
      return Number.isInteger(row?.ParentProcessId) &&
        typeof row.CommandLine === "string" &&
        row.CommandLine
        ? { parent: row.ParentProcessId, command: row.CommandLine }
        : undefined;
    }
    const stdout = await queryProcess("ps", ["-o", "ppid=,command=", "-p", String(pid)], 2_000);
    const match = /^\s*(\d+)\s+([\s\S]*)$/.exec(stdout);
    return match ? { parent: Number(match[1]), command: match[2]! } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stop plugin processes a previous worker left behind. A worker that is
 * killed outright cannot stop its plugins; they normally notice the closed
 * channel and leave, but one stuck in a synchronous loop never does.
 *
 * Several workers can share one home directory, so a record alone proves
 * nothing. A process is only stopped when it still carries the record's random
 * token on its command line (a recycled process id is never signalled) and the
 * worker that started it has exited. On POSIX the plugin is reparented; on
 * Windows we probe the creator PID. Returns the ids of the stopped plugins.
 */
export async function reapLeftoverPluginProcesses(pidDir: string): Promise<string[]> {
  let names: string[];
  try {
    names = readdirSync(pidDir);
  } catch {
    return [];
  }
  const reaped: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = join(pidDir, name);
    try {
      const record = JSON.parse(readFileSync(file, "utf8")) as {
        pid?: unknown;
        token?: unknown;
        moduleId?: unknown;
        owner?: unknown;
      };
      const { pid, owner, token } = record;
      if (
        typeof pid === "number" &&
        Number.isInteger(pid) &&
        pid > 1 &&
        typeof owner === "number" &&
        Number.isInteger(owner) &&
        owner > 0 &&
        typeof token === "string" &&
        /^[a-f0-9-]{36}$/.test(token) &&
        groupAlive(pid)
      ) {
        // Windows keeps the creator PID after its exit. Preserve the record if
        // that PID is still live (also conservative if it has been reused).
        if (process.platform === "win32" && (owner === 1 || groupAlive(owner))) continue;
        const info = await processInfo(pid);
        if (!info) continue; // Unknown identity: leave it for the next sweep.
        if (info.command.includes(`${PROCESS_MARKER}${token}`)) {
          // The creator stays recorded on Windows, while POSIX adopts orphans.
          if (process.platform === "win32" ? info.parent !== owner : info.parent === owner)
            continue;
          await killProcessGroup(pid, { graceMs: 0 });
          if (process.platform === "win32" && groupAlive(pid)) continue;
          reaped.push(String(record.moduleId ?? pid));
        }
      }
    } catch {
      /* an unreadable record is only removed */
    }
    rmSync(file, { force: true });
  }
  return reaped;
}
