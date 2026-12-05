import { randomUUID } from "node:crypto";
import type { Transport } from "../protocol/transport.js";

const timeoutMs = 4_000;

export type PluginNotificationAuthority = (params: {
  installKey: string;
  digest: string;
  input: unknown;
}) => Promise<void>;

export function createPluginNotificationAuthority(
  transport: Pick<Transport, "send" | "onMessage">,
) {
  const pending = new Map<string, (error?: string) => void>();
  transport.onMessage((message) => {
    if (
      !message ||
      typeof message !== "object" ||
      "method" in message ||
      typeof message.id !== "string"
    )
      return;
    const failure = message.error?.message;
    pending.get(message.id)?.(
      !failure && message.result === true
        ? undefined
        : failure && /^[A-Z_]{3,25}$/.test(failure)
          ? failure
          : "OPERATION_FAILED",
    );
  });
  const send: PluginNotificationAuthority = (params) =>
    new Promise((resolve, reject) => {
      if (pending.size >= 64) return reject(new Error("RATE_LIMITED"));
      const id = `native-plugin-notification-${randomUUID()}`;
      const finish = (error?: string) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(new Error(error));
        else resolve();
      };
      const timer = setTimeout(() => finish("TIMEOUT"), timeoutMs);
      pending.set(id, finish);
      try {
        transport.send({
          jsonrpc: "2.0",
          id,
          method: "desktop/capability",
          params: {
            action: "call",
            capability: "notifications",
            method: "send",
            expiresAtMs: Date.now() + timeoutMs,
            ...params,
          },
        });
      } catch {
        finish("OPERATION_FAILED");
      }
    });
  return {
    send,
    close: () => {
      for (const finish of pending.values()) finish("CANCELLED");
    },
  };
}
