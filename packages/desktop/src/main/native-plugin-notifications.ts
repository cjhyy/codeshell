import { nativePluginNotificationsGranted } from "@cjhyy/code-shell-core";
import { isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import { readUserFeatureFlags } from "./capability-modules-env.js";
import { dlog } from "./desktop-logger.js";
import type { ParsedWorkerLine } from "./worker-line.js";

const requestsPerWindow = 30;
const windowMs = 10_000;

const desktopNotifications = {
  authorize: (installKey: string, digest: string) =>
    isFeatureEnabled(readUserFeatureFlags(process.cwd()), "native_plugins") &&
    nativePluginNotificationsGranted(installKey, digest),
  load: () => import("./system-notification.js"),
};

export function createNativePluginNotifications(
  sendLine: (line: string) => void,
  generation: () => number,
  notifications: {
    authorize(installKey: string, digest: string): boolean;
    load(): Promise<Pick<typeof import("./system-notification.js"), "showSystemNotification">>;
  } = desktopNotifications,
) {
  const rates = new Map<string, { expires: number; used: number }>();
  return (_line: string, parsed: ParsedWorkerLine): boolean => {
    const message = parsed.message as { id?: unknown; params?: Record<string, unknown> } | null;
    const id = message?.id;
    if (typeof id !== "string" || !/^native-plugin-notification-[a-f0-9-]{36}$/.test(id))
      return true;
    const originGeneration = generation();
    const reply = (error?: string) => {
      if (generation() !== originGeneration) return;
      sendLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          ...(error ? { error: { code: -32003, message: error } } : { result: true }),
        }),
      );
    };
    const params = message?.params;
    if (
      params?.action !== "call" ||
      params.capability !== "notifications" ||
      params.method !== "send"
    ) {
      reply("NOT_SUPPORTED");
      return true;
    }
    const { installKey, digest, input, expiresAtMs } = params;
    if (
      typeof installKey !== "string" ||
      !installKey ||
      installKey.length > 512 ||
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      typeof expiresAtMs !== "number" ||
      !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs - Date.now() > 4_000 ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    ) {
      reply("INVALID_ARGUMENT");
      return true;
    }
    const { title, body } = input as { title?: unknown; body?: unknown };
    if (
      typeof title !== "string" ||
      !title.trim() ||
      /[\r\n]/.test(title) ||
      title.length > 160 ||
      (body !== undefined && (typeof body !== "string" || body.length > 2048)) ||
      Object.keys(input).some((key) => key !== "title" && key !== "body")
    ) {
      reply("INVALID_ARGUMENT");
      return true;
    }
    void notifications
      .load()
      .then(({ showSystemNotification }) => {
        if (generation() !== originGeneration) return;
        if (!notifications.authorize(installKey, digest)) {
          reply("PERMISSION_DENIED");
          return;
        }
        if (Date.now() >= expiresAtMs) {
          reply("TIMEOUT");
          return;
        }
        const now = performance.now();
        for (const [key, value] of rates) if (value.expires <= now) rates.delete(key);
        const rate = rates.get(installKey) ?? { expires: now + windowMs, used: 0 };
        if (rate.used >= requestsPerWindow) {
          reply("RATE_LIMITED");
          return;
        }
        ++rate.used;
        rates.set(installKey, rate);
        showSystemNotification({ title, subtitle: installKey, body });
        dlog("plugin", "plugin.notification.accepted", { installKey });
        reply();
      })
      .catch(() => reply("OPERATION_FAILED"));
    return true;
  };
}
