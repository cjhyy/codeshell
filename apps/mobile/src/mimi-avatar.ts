/**
 * Mimi's avatar follows the character selected on the desktop (its
 * MimiAppearance id). The phone bundles one idle-frame portrait per known
 * character, so only the id crosses the wire; a desktop that does not send it,
 * or names a character this build does not know, shows the default portrait.
 */
export const MIMI_AVATARS = ["mimi", "shiro", "maki"] as const;
export type MimiAvatarKey = (typeof MIMI_AVATARS)[number];
export const MIMI_DEFAULT_AVATAR: MimiAvatarKey = "mimi";

const BY_APPEARANCE: Readonly<Record<string, MimiAvatarKey>> = {
  "mimi-sprite": "mimi",
  "shiro-sprite": "shiro",
  "maki-sprite": "maki",
};

export function mimiAvatarFor(appearance: unknown): MimiAvatarKey {
  return typeof appearance === "string" &&
    Object.prototype.hasOwnProperty.call(BY_APPEARANCE, appearance)
    ? BY_APPEARANCE[appearance]!
    : MIMI_DEFAULT_AVATAR;
}

/** The `appearance` field of GET /api/v1/mobile-workbench/mimi, when present. */
export function readMimiAppearance(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const appearance = (value as { appearance?: unknown }).appearance;
  return typeof appearance === "string" && appearance ? appearance : undefined;
}

/**
 * Chronological rows where one of Mimi's turns begins: the first row after the
 * owner's message (or the first loaded row). Her avatar heads each turn rather
 * than every tool call inside it.
 */
export function mimiTurnStarts(rows: readonly { id: string; kind: string }[]): ReadonlySet<string> {
  const starts = new Set<string>();
  let afterUser = true;
  for (const row of rows) {
    if (row.kind === "user") afterUser = true;
    else if (row.kind === "system" || row.kind === "system_error") continue;
    else if (afterUser) {
      starts.add(row.id);
      afterUser = false;
    }
  }
  return starts;
}
