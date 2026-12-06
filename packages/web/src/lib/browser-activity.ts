const browserTools = new Set([
  "browser_navigate",
  "browser_observe",
  "browser_act",
  "browser_inspect",
]);

export function isBrowserActivityTool(name: string): boolean {
  return browserTools.has(name.toLowerCase());
}

/** The card shows plain text: drop inline Markdown syntax the reply would have rendered. */
function plainInline(line: string): string {
  return line
    .replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)/, "")
    .replace(/\[([^[\]]+)\]\([^()\s]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

/** Use the model's next visible sentence, with no extra model request. */
export function browserActivitySummary(text?: string): string | undefined {
  const first = text?.trim().split(/\n/, 1)[0]?.trim();
  // The summary keeps at most 220 characters; bound the text the patterns scan.
  const line = first === undefined ? undefined : plainInline(first.slice(0, 600));
  return line?.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0].slice(0, 220);
}

export function browserActivityNeedsAttention(result?: string): boolean {
  return !!result && /^(Browser handoff:|Download [a-f0-9-]+ \(|Downloaded to )/i.test(result);
}

export type { BrowserActivityPage } from "@cjhyy/code-shell-core";

export function browserDownloadId(result?: string): string | undefined {
  return /^Download ([a-f0-9-]{36}) \(/i.exec(result ?? "")?.[1];
}

export function settleBrowserDownload(
  current: string | undefined,
  agentId: string,
  final: unknown,
): string | undefined {
  if (
    typeof final !== "string" ||
    !current ||
    !agentId.startsWith("browser-download-") ||
    agentId.slice("browser-download-".length) !== browserDownloadId(current)
  )
    return;
  return final;
}
