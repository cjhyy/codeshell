/**
 * Entry of a native plugin process. This file, not the plugin's own entry, is
 * what the agent worker starts: it waits for `init`, imports the plugin from
 * its verified snapshot, hands `setup` a `ctx`, reports what was registered
 * and then serves calls until the channel closes.
 *
 * It deliberately imports nothing from core beyond the protocol definitions:
 * a plugin process holds no engine, no settings and no credentials.
 */

import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import type {
  PluginAutomationSummary,
  PluginCoreToolResult,
  PluginContext,
  PluginHostCapabilities,
  PluginModelInput,
  PluginModelResult,
  PluginSessionSummary,
  PluginSessionTranscript,
  PluginSessionEventKind,
  PluginSessionInjectionOptions,
  PluginSessionInjectionReceipt,
} from "../plugin-sdk.js";
import type { AgentPanelDescriptor, AgentPanelToolDescriptor } from "../tool-system/panel-bridge.js";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  EFFECT_CLEANUP_MS,
  fitsPluginMessage,
  MAX_HOOK_TIMEOUT_MS,
  MAX_TOOL_TIMEOUT_MS,
  PLUGIN_PROTOCOL_VERSION,
  type NativeDeclarations,
  type PluginInvocationKind,
  pluginSessionEventKinds,
  type PluginHostCapability,
  type PluginCoreCapability,
  type PluginProcessInit,
  type PluginToWorkerMessage,
  type WorkerToPluginMessage,
} from "./protocol.js";
import { skipCurrentDirectoryForPrograms } from "../utils/exec.js";

skipCurrentDirectoryForPrograms();
type Handler = (payload: unknown, options: { signal: AbortSignal }) => unknown;
type Effect = (signal: AbortSignal) => unknown;

class PluginError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const handlers: Record<PluginInvocationKind, Map<string, Handler>> = {
  hook: new Map(),
  tool: new Map(),
  context: new Map(),
  event: new Map(),
};
const declarations: NativeDeclarations = {
  hooks: [],
  tools: [],
  presets: [],
  presetExtensions: [],
  promptSections: [],
  context: [],
  background: false,
};
const effects: Effect[] = [];
const running = new Map<number, AbortController>();
let registering = false;
/** The running effects: aborted through `controller`, cleaned up once `started` settles. */
let background: { controller: AbortController; started: Promise<unknown[]> } | undefined;
let leaving = false;
let hostCapabilities: readonly PluginHostCapability[] = [];
let coreCapabilities: readonly PluginCoreCapability[] = [];
let nextCapabilityCall = 0;
const capabilityCalls = new Map<number, (error?: string, result?: unknown) => void>();
const invocation = new AsyncLocalStorage<number>();

function send(message: PluginToWorkerMessage): void {
  // The worker going away closes the channel; there is nobody left to tell.
  if (process.connected) process.send?.(message);
}

function requestCapability<T>(
  request:
    | { t: "host-call"; capability: PluginHostCapability; method: string; input: unknown }
    | { t: "core-call"; capability: PluginCoreCapability; input: unknown },
): Promise<T> {
  const invocationId = invocation.getStore();
  const signal = (invocationId === undefined ? background?.controller : running.get(invocationId))
    ?.signal;
  const available =
    request.t === "host-call"
      ? hostCapabilities.includes(request.capability)
      : coreCapabilities.includes(request.capability);
  if (!available || !signal || signal.aborted)
    return Promise.reject(new PluginError("PERMISSION_DENIED", "Capability is unavailable"));
  if (request.capability !== "notifications" && invocationId === undefined)
    return Promise.reject(
      new PluginError("SESSION_REQUIRED", "This action requires a running tool"),
    );
  if (capabilityCalls.size >= 16 || !fitsPluginMessage(request.input))
    return Promise.reject(new PluginError("RATE_LIMITED", "Too many pending capability calls"));
  return new Promise((resolve, reject) => {
    const id = ++nextCapabilityCall;
    const abort = () => finish("CANCELLED");
    const finish = (error?: string, result?: unknown) => {
      if (!capabilityCalls.delete(id)) return;
      signal.removeEventListener("abort", abort);
      if (error)
        reject(new PluginError(error, "Capability action was refused or could not be confirmed"));
      else resolve(result as T);
    };
    capabilityCalls.set(id, finish);
    signal.addEventListener("abort", abort, { once: true });
    send({ ...request, id, invocationId });
  });
}

function hostCall<T = void>(
  capability: PluginHostCapability,
  method: string,
  input: unknown,
): Promise<T> {
  return requestCapability<T>({ t: "host-call", capability, method, input });
}

const hostProviders: PluginHostCapabilities = {
  notifications: Object.freeze({ send: (input) => hostCall("notifications", "send", input) }),
  external: Object.freeze({
    openUrl: (input) => hostCall("external", "openUrl", input),
    revealPath: (input) => hostCall("external", "revealPath", input),
  }),
  automations: Object.freeze({
    list: () => hostCall<PluginAutomationSummary[]>("automations", "list", {}),
    create: (input) => hostCall<PluginAutomationSummary>("automations", "create", input),
  }),
  panels: Object.freeze({
    list: () => hostCall<AgentPanelDescriptor[]>("panels", "list", {}),
    open: (panelId) => hostCall("panels", "open", { panelId }),
  }),
};

function log(level: "debug" | "info" | "warn" | "error", parts: unknown[]): void {
  const message = parts
    .map((part) => (typeof part === "string" ? part : (JSON.stringify(part) ?? String(part))))
    .join(" ")
    .slice(0, 8_192);
  send({ t: "log", level, message });
}

function requireRegistering(what: string): void {
  if (!registering) {
    throw new PluginError("NOT_REGISTERING", `${what} can only be called during setup`);
  }
}

function requireName(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new PluginError("INVALID_REGISTRATION", `${what} needs a name`);
  }
  return value;
}

function requireFunction(value: unknown, what: string): Handler {
  if (typeof value !== "function") {
    throw new PluginError("INVALID_REGISTRATION", `${what} needs a function`);
  }
  return value as Handler;
}

function boundedTimeout(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.min(Math.floor(value), max)
    : fallback;
}

/** What a plugin passed, as a record to read fields from; it may be anything. */
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function buildContext(init: PluginProcessInit): PluginContext {
  return Object.freeze({
    plugin: Object.freeze({
      name: init.plugin.name,
      installKey: init.plugin.installKey,
      root: init.plugin.root,
      dataDir: init.plugin.dataDir,
      apiVersion: init.apiVersion,
    }),
    log: Object.freeze({
      debug: (...parts: unknown[]) => log("debug", parts),
      info: (...parts: unknown[]) => log("info", parts),
      warn: (...parts: unknown[]) => log("warn", parts),
      error: (...parts: unknown[]) => log("error", parts),
    }),
    hooks: Object.freeze({
      on(event: unknown, handler: unknown, rawOptions?: unknown) {
        requireRegistering("ctx.hooks.on");
        const options = fields(rawOptions);
        const name = requireName(event, "a hook");
        if (handlers.hook.has(name)) {
          throw new PluginError("INVALID_REGISTRATION", `hook "${name}" is already registered`);
        }
        handlers.hook.set(name, requireFunction(handler, `hook "${name}"`));
        declarations.hooks.push({
          event: name,
          timeoutMs: boundedTimeout(
            options.timeoutMs,
            DEFAULT_HOOK_TIMEOUT_MS,
            MAX_HOOK_TIMEOUT_MS,
          ),
          onError: options.onError === "deny" ? "deny" : "ignore",
        });
      },
    }),
    tools: Object.freeze({
      register(rawTool: unknown) {
        requireRegistering("ctx.tools.register");
        const tool = fields(rawTool);
        const name = requireName(tool.name, "a tool");
        if (handlers.tool.has(name)) {
          throw new PluginError("INVALID_REGISTRATION", `tool "${name}" is already registered`);
        }
        handlers.tool.set(name, requireFunction(tool.execute, `tool "${name}"`));
        declarations.tools.push({
          name,
          description: typeof tool.description === "string" ? tool.description : "",
          inputSchema:
            tool.inputSchema && typeof tool.inputSchema === "object"
              ? (tool.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} },
          readOnly: tool.readOnly === true,
          concurrencySafe: tool.concurrencySafe === true,
          timeoutMs: boundedTimeout(tool.timeoutMs, DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS),
          exposure: tool.exposure === "always" ? "always" : "preset",
        });
      },
    }),
    presets: Object.freeze({
      add(rawPreset: unknown) {
        requireRegistering("ctx.presets.add");
        const preset = fields(rawPreset);
        const name = requireName(preset.name, "a preset");
        declarations.presets.push({
          name,
          label: typeof preset.label === "string" ? preset.label : name,
          description: typeof preset.description === "string" ? preset.description : "",
          promptSections: strings(preset.promptSections),
          builtinTools: strings(preset.builtinTools),
          defaultPermissionRules: (Array.isArray(preset.defaultPermissionRules)
            ? preset.defaultPermissionRules
            : []
          ).flatMap((rule: Record<string, unknown>) =>
            typeof rule?.tool === "string" &&
            (rule.decision === "allow" || rule.decision === "deny" || rule.decision === "ask")
              ? [
                  {
                    tool: rule.tool,
                    decision: rule.decision,
                    ...(typeof rule.reason === "string" ? { reason: rule.reason } : {}),
                  },
                ]
              : [],
          ),
        });
      },
      extend(target: unknown, tools: unknown) {
        requireRegistering("ctx.presets.extend");
        const names = strings(typeof target === "string" ? [target] : target);
        const except =
          target && typeof target === "object" && !Array.isArray(target)
            ? strings((target as { allExcept?: unknown }).allExcept)
            : undefined;
        declarations.presetExtensions.push({
          target: except && names.length === 0 ? { allExcept: except } : { presets: names },
          tools: strings(tools),
        });
      },
    }),
    prompt: Object.freeze({
      section(name: unknown, text: unknown) {
        requireRegistering("ctx.prompt.section");
        declarations.promptSections.push({
          name: requireName(name, "a prompt section"),
          text: typeof text === "string" ? text : "",
        });
      },
    }),
    context: Object.freeze({
      provide(name: unknown, provider: unknown) {
        requireRegistering("ctx.context.provide");
        const key = requireName(name, "a context provider");
        if (handlers.context.has(key)) {
          throw new PluginError("INVALID_REGISTRATION", `context "${key}" is already registered`);
        }
        handlers.context.set(key, requireFunction(provider, `context "${key}"`));
        declarations.context.push({ name: key });
      },
    }),
    effect(effect: unknown) {
      requireRegistering("ctx.effect");
      effects.push(requireFunction(effect, "ctx.effect") as unknown as Effect);
      declarations.background = true;
    },
    // Core capabilities stay unavailable until their host gates are installed.
    core: Object.freeze({
      has: (name: string) => coreCapabilities.some((available) => available === name),
      llm: Object.freeze({
        complete: (input: PluginModelInput) =>
          requestCapability<PluginModelResult>({ t: "core-call", capability: "llm", input }),
      }),
      tools: Object.freeze({
        call: (name: string, input: Record<string, unknown>) =>
          requestCapability<PluginCoreToolResult>({
            t: "core-call",
            capability: "tools.call",
            input: { name, input },
          }),
      }),
      session: Object.freeze({
        inject: (text: string, options?: PluginSessionInjectionOptions) =>
          requestCapability<PluginSessionInjectionReceipt>({
            t: "core-call",
            capability: "session.inject",
            input: { text, options },
          }),
      }),
      sessions: Object.freeze({
        list: () =>
          requestCapability<PluginSessionSummary[]>({
            t: "core-call",
            capability: "sessions.read",
            input: { method: "list" },
          }),
        read: (sessionId: string) =>
          requestCapability<PluginSessionTranscript>({
            t: "core-call",
            capability: "sessions.read",
            input: { method: "read", sessionId },
          }),
      }),
      events: Object.freeze({
        on(kind: PluginSessionEventKind, handler: unknown) {
          requireRegistering("ctx.core.events.on");
          if (!pluginSessionEventKinds.includes(kind) || handlers.event.has(kind))
            throw new PluginError(
              "INVALID_REGISTRATION",
              "Unknown or duplicate event subscription",
            );
          handlers.event.set(kind, requireFunction(handler, `event "${kind}"`));
          (declarations.events ??= []).push(kind);
        },
      }),
    }),
    host: Object.freeze({
      kind: init.host.kind,
      has: (name: string) => hostCapabilities.some((available) => available === name),
      use<K extends PluginHostCapability>(name: K): PluginHostCapabilities[K] {
        if (!hostCapabilities.includes(name))
          throw new PluginError(
            "PERMISSION_DENIED",
            "The requested Host capability is unavailable",
          );
        if (name.startsWith("panel:"))
          return Object.freeze({
            tools: () => hostCall<AgentPanelToolDescriptor[]>(name, "tools", {}),
            invoke: (toolName: string, args: Record<string, unknown>) =>
              hostCall<unknown>(name, "invoke", { toolName, args }),
          }) as PluginHostCapabilities[K];
        return hostProviders[name];
      },
    }),
  });
}

async function startUp(init: PluginProcessInit): Promise<void> {
  if (init.protocol !== PLUGIN_PROTOCOL_VERSION) {
    throw new PluginError("PROTOCOL_MISMATCH", `unsupported plugin protocol ${init.protocol}`);
  }
  const loaded = (await import(pathToFileURL(join(init.plugin.root, init.plugin.main)).href)) as {
    default?: unknown;
  };
  const entry = loaded.default;
  const setup =
    typeof entry === "function" ? entry : (entry as { setup?: unknown } | undefined)?.setup;
  if (typeof setup !== "function") {
    throw new PluginError(
      "INVALID_ENTRY",
      "the plugin's default export must be a setup function or an object with setup(ctx)",
    );
  }
  registering = true;
  try {
    await (setup as (ctx: unknown) => unknown).call(entry, buildContext(init));
  } finally {
    registering = false;
  }
}

async function invoke(message: Extract<WorkerToPluginMessage, { t: "invoke" }>): Promise<void> {
  const controller = new AbortController();
  running.set(message.id, controller);
  try {
    if (message.kind === "event" && !coreCapabilities.includes("events"))
      throw new PluginError("PERMISSION_DENIED", "This event grant is unavailable");
    const handler = handlers[message.kind]?.get(message.name);
    if (!handler) {
      throw new PluginError("NOT_REGISTERED", `no ${message.kind} named "${message.name}"`);
    }
    const reply =
      (await invocation.run(message.id, () =>
        handler(message.payload, { signal: controller.signal }),
      )) ?? null;
    const value = message.kind === "event" ? null : reply;
    if (!fitsPluginMessage(value)) {
      throw new PluginError("RESULT_TOO_LARGE", "the result does not fit in one message");
    }
    send({ t: "result", id: message.id, ok: true, value });
  } catch (error) {
    send({
      t: "result",
      id: message.id,
      ok: false,
      error: {
        code: error instanceof PluginError ? error.code : "HANDLER_ERROR",
        message: String((error as Error)?.message ?? error).slice(0, 2_000),
      },
    });
  } finally {
    running.delete(message.id);
    controller.abort();
  }
}

function startBackground(): void {
  if (background || leaving) return;
  const controller = new AbortController();
  const started = Promise.resolve().then(async () => {
    const cleanups: unknown[] = [];
    for (const effect of effects) {
      // Stopped while starting: the rest never start.
      if (controller.signal.aborted) break;
      try {
        cleanups.push(await effect(controller.signal));
      } catch (error) {
        log("error", ["effect failed to start:", String(error)]);
      }
    }
    return cleanups;
  });
  background = { controller, started };
}

/** Abort the effects and run their cleanups, including those of effects still starting. */
async function stopBackground(): Promise<void> {
  const stopping = background;
  if (!stopping) return;
  background = undefined;
  stopping.controller.abort();
  for (const cleanup of await stopping.started) {
    try {
      if (typeof cleanup === "function") await cleanup();
    } catch (error) {
      log("warn", ["effect cleanup failed:", String(error)]);
    }
  }
}

/**
 * Exit, and take along whatever the plugin started. The worker starts this
 * process detached, so it leads its own process group and the plugin's own
 * child processes are in that group too.
 */
function exit(code: number): never {
  if (process.platform !== "win32") {
    // The signal reaches this process as well; it leaves through exit() instead.
    process.on("SIGTERM", () => {});
    try {
      process.kill(-process.pid, "SIGTERM");
    } catch {
      /* not a group leader: nothing else to take along */
    }
  }
  process.exit(code);
}

/**
 * The channel closed: the worker stopped this plugin, or is itself gone.
 * Background logic gets to clean up within a deadline, then the process goes.
 */
async function leave(): Promise<void> {
  if (leaving) return;
  leaving = true;
  for (const controller of running.values()) controller.abort();
  // Holds even when a cleanup never returns.
  setTimeout(() => exit(0), EFFECT_CLEANUP_MS);
  await stopBackground().catch(() => {});
  exit(0);
}

let failing = false;

/**
 * The plugin broke this process. The worker only sees an exit code, so the
 * reason goes out first, and the exit waits until it has been handed over:
 * a message still queued when the process exits is lost.
 */
function fail(what: string, error: unknown): void {
  if (failing) return;
  failing = true;
  setTimeout(() => exit(1), 1_000);
  const message = `${what}: ${String((error as Error)?.stack ?? error)}`.slice(0, 8_192);
  try {
    if (process.connected && process.send) {
      process.send({ t: "log", level: "error", message } satisfies PluginToWorkerMessage, () =>
        exit(1),
      );
      return;
    }
  } catch {
    /* the channel is closing */
  }
  exit(1);
}

process.on("message", (raw: WorkerToPluginMessage) => {
  switch (raw?.t) {
    case "init":
      hostCapabilities = raw.host.capabilities ?? [];
      coreCapabilities = raw.coreCapabilities ?? [];
      startUp(raw).then(
        () => send({ t: "ready", declarations }),
        (error) =>
          send({ t: "failed", error: String((error as Error)?.stack ?? error).slice(0, 4_000) }),
      );
      break;
    case "invoke":
      hostCapabilities = raw.capabilities ?? [];
      coreCapabilities = raw.coreCapabilities ?? [];
      void invoke(raw);
      break;
    case "cancel":
      running.get(raw.id)?.abort();
      break;
    case "background":
      hostCapabilities = raw.capabilities ?? [];
      coreCapabilities = raw.coreCapabilities ?? [];
      if (raw.run) startBackground();
      else void stopBackground().then(() => send({ t: "background-stopped" }));
      break;
    case "ping":
      hostCapabilities = raw.capabilities ?? [];
      coreCapabilities = raw.coreCapabilities ?? [];
      send({ t: "pong", id: raw.id });
      break;
    case "host-call-result":
    case "core-call-result":
      capabilityCalls.get(raw.id)?.(raw.error, raw.result);
      break;
  }
});

// Stopped by the worker, or the worker is gone: nothing is left to serve.
process.on("disconnect", () => {
  for (const finish of capabilityCalls.values()) finish("CANCELLED");
  void leave();
});

// A plugin that breaks itself is started again by the worker.
process.on("uncaughtException", (error) => fail("uncaught exception", error));
process.on("unhandledRejection", (reason) => fail("unhandled rejection", reason));
