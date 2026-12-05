import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import {
  nativePluginHostCapabilityGranted,
  type NativePluginHostCapability,
} from "@cjhyy/code-shell-core";
import type { PluginAutomationInput } from "@cjhyy/code-shell-core/plugin";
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

interface DesktopEffects {
  showSystemNotification(input: { title: string; subtitle: string; body?: string }): boolean;
  openExternal(url: string): Promise<void>;
  showItemInFolder(path: string): void;
  automation?(
    sessionId: string,
    operation: { method: "list" } | { method: "create"; input: PluginAutomationInput },
    assertCurrent: () => void,
    requestId: string,
  ): Promise<unknown>;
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
      automation: async (sessionId, operation, assertCurrent, id) =>
        (await import("./native-plugin-automations.js")).runNativePluginAutomation(
          sessionId,
          operation,
          assertCurrent,
          undefined,
          id,
        ),
    };
  },
};

function requestedEffect(
  installKey: string,
  capability: NativePluginHostCapability,
  method: unknown,
  rawInput: unknown,
  sessionId: unknown,
  requestId: string,
): ((effects: DesktopEffects, assertCurrent: () => void) => unknown) | undefined {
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
    return (effects, assertCurrent) => {
      if (!effects.automation) throw new Error("NOT_SUPPORTED");
      return effects.automation(sessionId, operation, assertCurrent, requestId);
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
  const rates = new Map<string, { expires: number; used: number }>();
  return (_line: string, parsed: ParsedWorkerLine): boolean => {
    const message = parsed.message as { id?: unknown; params?: Record<string, unknown> } | null;
    const id = message?.id;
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
      expiresAtMs - now > 4_000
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
    const dispatch = requestedEffect(installKey, name, method, input, sessionId, id);
    if (!dispatch) {
      reply("INVALID_ARGUMENT");
      return true;
    }
    void deps
      .load()
      .then(async (effects) => {
        const assertCurrent = () => {
          if (generation() !== originGeneration) throw new Error("CANCELLED");
          if (!deps.authorize(installKey, digest, name)) throw new Error("PERMISSION_DENIED");
          if (Date.now() >= expiresAtMs) throw new Error("TIMEOUT");
        };
        assertCurrent();
        const clock = performance.now();
        for (const [key, value] of rates) if (value.expires <= clock) rates.delete(key);
        const rate = rates.get(installKey) ?? { expires: clock + windowMs, used: 0 };
        if (rate.used >= requestsPerWindow) {
          reply("RATE_LIMITED");
          return;
        }
        ++rate.used;
        rates.set(installKey, rate);
        const result = await dispatch(effects, assertCurrent);
        if (name === "automations" && method === "list") assertCurrent();
        dlog("bridge", "plugin.host_action.accepted", { installKey, capability, method });
        reply(undefined, result ?? true);
      })
      .catch((error: unknown) =>
        reply(
          error instanceof Error &&
            /^(PATH_CHANGED|PERMISSION_DENIED|TIMEOUT|CANCELLED|SESSION_REQUIRED|NOT_SUPPORTED|RESULT_TOO_LARGE)$/.test(
              error.message,
            )
            ? "PATH_CHANGED"
            : "OPERATION_FAILED",
        ),
      );
    return true;
  };
}
