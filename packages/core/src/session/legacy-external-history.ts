/** Older transcript writers used these persisted provider tags instead of stamping input events. */
export function hasLegacyExternalToolHistory(provider: string): boolean {
  return provider === "codex" || provider === "claude-code";
}
