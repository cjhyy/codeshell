/** Existing external session readers. A directory descriptor alone does not supply a history reader. */
export const externalSessionSources = {
  codex: { runtimeId: "codex", label: "Codex", directory: "~/.codex" },
  claude: { runtimeId: "claude-code", label: "Claude Code", directory: "~/.claude" },
} as const;

export type ExternalSessionSource = keyof typeof externalSessionSources;

export const externalSessionVisibilityPrefix = "externalSessions.visible.";

export function externalSessionVisibilityKey(runtimeId: string): string {
  return externalSessionVisibilityPrefix + runtimeId;
}

export function settingsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function externalSessionVisibility(settings: unknown) {
  const pet = settingsRecord(settingsRecord(settings).pet);
  return settingsRecord(settingsRecord(pet.externalSessions).visible);
}

export function externalSessionVisibilityPatch(runtimeId: string, enabled: boolean) {
  return { externalSessions: { visible: { [runtimeId]: enabled } } };
}
