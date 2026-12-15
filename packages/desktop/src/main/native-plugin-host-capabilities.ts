import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import {
  nativePluginHostCapabilityGranted,
  type NativePluginHostCapability,
} from "@cjhyy/code-shell-core";
import type { NativePluginAutomationRequest } from "../host/automation/commands.js";
import { parsePluginAutomationInput } from "@cjhyy/code-shell-core/internal";
import { isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import { readUserFeatureFlags } from "./capability-modules-env.js";
import { dlog } from "./desktop-logger.js";
import type { ParsedWorkerLine } from "./worker-line.js";

const methods = {
  notifications: ["send"],
  external: ["openUrl", "revealPath"],
  automations: ["list", "create"],
} as const;
const requestsPerWindow = 30;
const windowMs = 10_000;
const scheduleLimit = 512;
const frameLifetimeMs = 4_000;

// No live or withdrawn ID can be evicted at capacity. Only full-table
// refusals enter these fixed Bloom filters. Four seconds of valid deadlines
// can span at most five seconds on the clock. Partition by the original
// deadline so even sustained overflow ages out, without sliding on replay.
// Collisions may rate-limit another frame, never admit a rejected one.
function scheduleOverflow() {
  const slots = frameLifetimeMs / 1000 + 1;
  const buckets: Array<{ bits: Uint32Array; until: number }> = [];
  return (id: string, now: number, expires: number, full: boolean) => {
    const slot = Math.floor(expires / 1000) % slots;
    let bucket = buckets[slot];
    if (!bucket || now >= bucket.until) {
      if (!full) return false;
      bucket = buckets[slot] = { bits: new Uint32Array(1024), until: expires };
    }
    if (full) bucket.until = Math.max(bucket.until, expires);
    const hash = createHash("sha256").update(id).digest();
    for (let i = 0; i < 16; i += 2) {
      const index = hash.readUInt16LE(i);
      const word = (index >>> 5) % bucket.bits.length;
      const mask = 1 << (index % 32);
      if (full) bucket.bits[word] = bucket.bits[word]! | mask;
      else if (!(bucket.bits[word]! & mask)) return false;
    }
    return true;
  };
}

interface DesktopEffects {
  showSystemNotification(input: { title: string; subtitle: string; body?: string }): boolean;
  openExternal(url: string): Promise<void>;
  showItemInFolder(path: string): void;
  automation?(
    request: NativePluginAutomationRequest,
    assertCurrent: () => void,
    signal: AbortSignal,
  ): Promise<unknown>;
}

// Main owns native effects, but only the connected Host owns the scheduler.
let automation: DesktopEffects["automation"];
export function bindNativePluginAutomations(run: NonNullable<DesktopEffects["automation"]>) {
  automation = run;
  return () => {
    if (automation === run) automation = undefined;
  };
}

const desktop = {
  authorize: (installKey: string, digest: string, capability: NativePluginHostCapability) =>
    isFeatureEnabled(readUserFeatureFlags(process.cwd()), "native_plugins") &&
    nativePluginHostCapabilityGranted(installKey, digest, capability),
  async load(): Promise<DesktopEffects> {
    const [{ showSystemNotification }, { shell }] = await Promise.all([
      import("./system-notification.js"),
      import("electron"),
    ]);
    return {
      showSystemNotification,
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      automation,
    };
  },
};

function requestedEffect(
  installKey: string,
  capability: NativePluginHostCapability,
  method: unknown,
  rawInput: unknown,
  sessionId: unknown,
  request: Pick<NativePluginAutomationRequest, "requestId" | "digest" | "expiresAtMs">,
):
  | ((effects: DesktopEffects, assertCurrent: () => void, signal?: AbortSignal) => unknown)
  | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return;
  const input = rawInput as Record<string, unknown>;
  if (capability === "notifications" && method === "send") {
    const { title, body } = input;
    if (
      typeof title !== "string" ||
      !title.trim() ||
      title.length > 160 ||
      /[\r\n]/.test(title) ||
      (body !== undefined && (typeof body !== "string" || body.length > 2048)) ||
      Object.keys(input).some((key) => key !== "title" && key !== "body")
    )
      return;
    return (effects) => {
      effects.showSystemNotification({ title, subtitle: installKey, body });
    };
  }
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256) return;
  if (capability === "automations") {
    const operation =
      method === "list"
        ? Object.keys(input).length === 0
          ? { method: "list" as const }
          : undefined
        : (() => {
            const job = parsePluginAutomationInput(input);
            return job && { method: "create" as const, input: job };
          })();
    if (!operation) return;
    return (effects, assertCurrent, signal) => {
      if (!effects.automation || !signal) throw new Error("NOT_SUPPORTED");
      return effects.automation(
        { ...request, installKey, sessionId, operation },
        assertCurrent,
        signal,
      );
    };
  }
  if (method === "openUrl") {
    const { url } = input;
    if (Object.keys(input).length !== 1 || typeof url !== "string" || url.length > 2048) return;
    try {
      const checked = new URL(url);
      if (
        checked.href !== url ||
        checked.protocol !== "https:" ||
        !checked.hostname ||
        checked.username ||
        checked.password
      )
        return;
      return (effects) => effects.openExternal(url);
    } catch {
      return undefined;
    }
  }
  const { path, root, source } = input;
  if (
    Object.keys(input).length !== 3 ||
    typeof path !== "string" ||
    typeof root !== "string" ||
    typeof source !== "string" ||
    ![path, root, source].every((value) => isAbsolute(value) && value.length <= 16_384)
  )
    return;
  const remainder = relative(root, path);
  if (remainder === ".." || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) return;
  return (effects) => {
    if (realpathSync(root) !== root || realpathSync(source) !== path || realpathSync(path) !== path)
      throw new Error("PATH_CHANGED");
    effects.showItemInFolder(path);
  };
}

export function createNativePluginHostCapabilities(
  sendLine: (line: string) => void,
  generation: () => number,
  deps: typeof desktop = desktop,
) {
  // Keep withdrawn and failed IDs until their original frame expires. Successful retries
  // still go through the durable creation key and fresh authorization.
  const schedules = new Map<string, { controller: AbortController; expires: number }>();
  const overflow = scheduleOverflow();
  const rates = new Map<string, { expires: number; used: number }>();
  const route = (_line: string, parsed: ParsedWorkerLine): boolean => {
    const message = parsed.message as { id?: unknown; params?: Record<string, unknown> } | null;
    const id = message?.id;
    if (id === undefined && message?.params?.action === "cancel") {
      const requestId = message.params.requestId;
      if (typeof requestId === "string") schedules.get(requestId)?.controller.abort();
      return true;
    }
    if (typeof id !== "string" || !/^native-plugin-capability-[a-f0-9-]{36}$/.test(id)) return true;
    const originGeneration = generation();
    const reply = (error?: string, result: unknown = true) => {
      if (generation() !== originGeneration) return;
      sendLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          ...(error ? { error: { code: -32003, message: error } } : { result }),
        }),
      );
    };
    const { action, capability, method, input, installKey, digest, expiresAtMs, sessionId } =
      message?.params ?? {};
    const now = Date.now();
    if (
      typeof installKey !== "string" ||
      !installKey ||
      installKey.length > 512 ||
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      typeof expiresAtMs !== "number" ||
      !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs - now > frameLifetimeMs
    ) {
      reply("INVALID_ARGUMENT");
      return true;
    }
    if (now >= expiresAtMs) {
      reply("TIMEOUT");
      return true;
    }
    if (action === "describe") {
      const available = (Object.keys(methods) as NativePluginHostCapability[])
        .filter((name) => deps.authorize(installKey, digest, name))
        .map((name) => ({ capability: name, methods: methods[name] }));
      reply(undefined, { capabilities: available });
      return true;
    }
    if (
      action !== "call" ||
      typeof capability !== "string" ||
      !Object.hasOwn(methods, capability)
    ) {
      reply("NOT_SUPPORTED");
      return true;
    }
    const name = capability as NativePluginHostCapability;
    if (!methods[name].some((supported) => supported === method)) {
      reply("NOT_SUPPORTED");
      return true;
    }
    const dispatch = requestedEffect(installKey, name, method, input, sessionId, {
      requestId: id,
      digest,
      expiresAtMs,
    });
    if (!dispatch) {
      reply("INVALID_ARGUMENT");
      return true;
    }
    const controller = name === "automations" ? new AbortController() : undefined;
    if (controller) {
      for (const [key, entry] of schedules) if (entry.expires <= now) schedules.delete(key);
      const existing = schedules.get(id);
      if (existing) {
        if (existing.controller.signal.aborted) reply("CANCELLED");
        return true;
      }
      if (overflow(id, now, expiresAtMs, schedules.size >= scheduleLimit)) {
        reply("RATE_LIMITED");
        return true;
      }
      schedules.set(id, { controller, expires: expiresAtMs });
    }
    void deps
      .load()
      .then(async (effects) => {
        const assertCurrent = () => {
          if (generation() !== originGeneration || controller?.signal.aborted)
            throw new Error("CANCELLED");
          if (!deps.authorize(installKey, digest, name)) throw new Error("PERMISSION_DENIED");
          if (Date.now() >= expiresAtMs) throw new Error("TIMEOUT");
        };
        assertCurrent();
        const clock = performance.now();
        for (const [key, value] of rates) if (value.expires <= clock) rates.delete(key);
        const rate = rates.get(installKey) ?? { expires: clock + windowMs, used: 0 };
        if (rate.used >= requestsPerWindow) {
          controller?.abort();
          reply("RATE_LIMITED");
          return;
        }
        ++rate.used;
        rates.set(installKey, rate);
        const result = await dispatch(effects, assertCurrent, controller?.signal);
        if (name === "automations" && method === "list") assertCurrent();
        dlog("bridge", "plugin.host_action.accepted", { installKey, capability, method });
        reply(undefined, result ?? true);
      })
      .catch((error: unknown) => {
        const withdrawn = controller?.signal.aborted;
        // A broken connection has an unknown outcome. A replay of the old
        // frame must never gain a fresh authorization after reconnection.
        controller?.abort();
        reply(
          error instanceof Error &&
            /^(PATH_CHANGED|PERMISSION_DENIED|TIMEOUT|CANCELLED|SESSION_REQUIRED|NOT_SUPPORTED|RESULT_TOO_LARGE)$/.test(
              error.message,
            )
            ? error.message
            : withdrawn
              ? "CANCELLED"
              : "OPERATION_FAILED",
        );
      })
      .finally(() => {
        if (
          controller &&
          !controller.signal.aborted &&
          schedules.get(id)?.controller === controller
        )
          schedules.delete(id);
      });
    return true;
  };
  return Object.assign(route, {
    workerExited() {
      // Generation only advances on the next start. Withdraw even if the
      // worker exits after the authorization callback but before store commit.
      for (const { controller } of schedules.values()) controller.abort();
    },
  });
}
