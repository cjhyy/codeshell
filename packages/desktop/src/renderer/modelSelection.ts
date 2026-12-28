type SettingsScope = "user" | "project";

export interface PersistDefaultTextModelArgs {
  key: string;
  getSettings: (scope: "user") => Promise<Record<string, unknown> | null | undefined>;
  writeSettings: (scope: SettingsScope, patch: Record<string, unknown>) => Promise<void>;
}

export async function persistDefaultTextModel({
  key,
  writeSettings,
}: PersistDefaultTextModelArgs): Promise<void> {
  await writeSettings("user", { defaults: { text: key } });
}
