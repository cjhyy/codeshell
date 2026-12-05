const browserTools = new Set([
  "browser_navigate",
  "browser_observe",
  "browser_act",
  "browser_inspect",
]);

export function isBrowserActivityTool(name: string): boolean {
  return browserTools.has(name.toLowerCase());
}

/** Use the model's next visible sentence, with no extra model request. */
export function browserActivitySummary(text?: string): string | undefined {
  const line = text?.trim().split(/\n/, 1)[0]?.trim();
  return line?.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0].slice(0, 220);
}

export function browserActivityNeedsAttention(result?: string): boolean {
  return !!result && /^(Browser handoff:|Download [a-f0-9-]+ \(|Downloaded to )/i.test(result);
}

export interface BrowserActivityPage {
  title: string;
  url: string;
  /** JPEG, restricted to the owning Desktop or paired mobile viewer. */
  thumbnail?: string;
}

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
