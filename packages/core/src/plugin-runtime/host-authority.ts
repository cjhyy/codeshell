import { randomUUID } from "node:crypto";
import type { PluginAutomationInput } from "../plugin-sdk.js";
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
  | { capability: "automations"; method: "list"; sessionId: string; input: Record<string, never> }
  | { capability: "automations"; method: "create"; sessionId: string; input: PluginAutomationInput }
);
export type PluginHostAuthority = (params: PluginHostCall) => Promise<unknown>;

export function createPluginHostAuthority(transport: Pick<Transport, "send" | "onMessage">) {
  const pending = new Map<string, (error?: string, result?: unknown) => void>();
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
      message.error
        ? failure && /^[A-Z_]{3,25}$/.test(failure)
          ? failure
          : "OPERATION_FAILED"
        : undefined,
      message.result,
    );
  });
  const send: PluginHostAuthority = (params) =>
    new Promise((resolve, reject) => {
      if (pending.size >= 64) return reject(new Error("RATE_LIMITED"));
      const id = `native-plugin-capability-${randomUUID()}`;
      const finish = (error?: string, result?: unknown) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(new Error(error));
        else if (params.capability === "automations" && result && typeof result === "object")
          resolve(result);
        else if (params.capability !== "automations" && result === true) resolve(undefined);
        else reject(new Error("OPERATION_FAILED"));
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
