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

/** Every source's own switch, by runtime id. A source nobody turned off is visible. */
export function externalSessionVisibility(settings: unknown): Record<string, boolean> {
  const pet = settingsRecord(settingsRecord(settings).pet);
  const visible = settingsRecord(settingsRecord(pet.externalSessions).visible);
  return Object.fromEntries(
    Object.values(externalSessionSources).map(({ runtimeId }) => [
      runtimeId,
      visible[runtimeId] !== false,
    ]),
  );
}

/** Stands in for settings that could not be read: an unseen "off" must stay off. */
export function externalSessionsHidden(scope: "user" | "project"): Record<string, unknown> {
  const ids = Object.values(externalSessionSources).map(({ runtimeId }) => runtimeId);
  return scope === "user"
    ? { pet: { externalSessions: { visible: Object.fromEntries(ids.map((id) => [id, false])) } } }
    : {
        capabilityOverrides: {
          pet: Object.fromEntries(ids.map((id) => [externalSessionVisibilityKey(id), "off"])),
        },
      };
}

export function externalSessionVisibilityPatch(runtimeId: string, enabled: boolean) {
  return { externalSessions: { visible: { [runtimeId]: enabled } } };
}
