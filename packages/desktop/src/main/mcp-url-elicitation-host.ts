import { parseMcpElicitationUrl } from "@cjhyy/code-shell-core/internal";
import type { ParsedWorkerLine } from "./worker-line.js";

/** URL-mode consent is handled before the worker request can reach a renderer. */
export function handleMcpUrlElicitation(
  line: ParsedWorkerLine,
  worker: { workerGeneration(): number; sendLine(line: string): boolean },
): boolean {
  const parsed = line.message as
    | { id?: unknown; method?: string; params?: { url?: unknown } }
    | undefined;
  if (parsed?.method !== "desktop/mcpElicitationOpen") return false;
  const id = parsed.id;
  if (typeof id !== "string" || !/^mcp-url-[A-Za-z0-9_-]{21}$/.test(id)) return true;
  const generation = worker.workerGeneration();
  void (async () => {
    let result = false;
    try {
      const url = parseMcpElicitationUrl(parsed.params?.url);
      // The bridge also runs inside headless fixtures. Load Electron only for an approved URL.
      const { shell } = await import("electron");
      await shell.openExternal(url.href);
      result = true;
    } catch {
      // The full authorization URL stays out of diagnostic messages.
    }
    if (generation === worker.workerGeneration())
      worker.sendLine(JSON.stringify({ jsonrpc: "2.0", id, result }));
  })();
  return true;
}
