import { randomUUID } from "node:crypto";
import type { Transport } from "../protocol/transport.js";

const timeoutMs = 4_000;

export type PluginHostCall = {
  installKey: string;
  digest: string;
} & (
  | { capability: "notifications"; method: "send"; input: unknown }
  | { capability: "external"; method: "openUrl"; sessionId: string; input: { url: string } }
  | {
      capability: "external";
      method: "revealPath";
      sessionId: string;
      input: { path: string; root: string; source: string };
    }
);
export type PluginHostAuthority = (params: PluginHostCall) => Promise<void>;

export function createPluginHostAuthority(transport: Pick<Transport, "send" | "onMessage">) {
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
  const send: PluginHostAuthority = (params) =>
    new Promise((resolve, reject) => {
      if (pending.size >= 64) return reject(new Error("RATE_LIMITED"));
      const id = `native-plugin-capability-${randomUUID()}`;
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
