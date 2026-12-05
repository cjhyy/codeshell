import { nanoid } from "nanoid";
import type { Transport } from "../protocol/transport.js";

export type McpUrlOpener = (url: string, signal: AbortSignal) => Promise<void>;
let opener: McpUrlOpener | undefined;

export function setMcpUrlOpener(value: McpUrlOpener | undefined): void {
  opener = value;
}

export function getMcpUrlOpener(): McpUrlOpener | undefined {
  return opener;
}

export function parseMcpElicitationUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.length > 4096 || /[\u0000-\u0020\u007f]/.test(raw))
    throw new Error("Invalid MCP authorization URL");
  const url = new URL(raw);
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password)
    throw new Error("MCP authorization requires an HTTPS destination");
  return url;
}

export function createDesktopMcpUrlOpener(
  transport: Pick<Transport, "send" | "onMessage">,
): McpUrlOpener {
  const pending = new Map<string, (ok: boolean) => void>();
  transport.onMessage((message) => {
    if ("method" in message || !("id" in message) || typeof message.id !== "string") return;
    pending.get(message.id)?.("result" in message && message.result === true);
  });
  return async (raw, signal) => {
    const url = parseMcpElicitationUrl(raw);
    signal.throwIfAborted();
    const id = `mcp-url-${nanoid()}`;
    await new Promise<void>((resolve, reject) => {
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        pending.delete(id);
        if (ok) resolve();
        else reject(new Error("MCP authorization link could not be opened"));
      };
      const abort = () => settle(false);
      const timer = setTimeout(abort, 10_000);
      pending.set(id, settle);
      signal.addEventListener("abort", abort, { once: true });
      try {
        transport.send({
          jsonrpc: "2.0",
          id,
          method: "desktop/mcpElicitationOpen",
          params: { url: url.href },
        });
      } catch {
        settle(false);
      }
    });
  };
}
