import type { PluginAutomationInput } from "../plugin-sdk.js";

/** Worker and Desktop agree on the exact automation input shown for approval. */
export function parsePluginAutomationInput(value: unknown): PluginAutomationInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const fields = [
    "name",
    "schedule",
    "prompt",
    "timezone",
    "once",
    "continueInSession",
    "permissionLevel",
  ];
  if (Object.keys(value).some((key) => !fields.includes(key))) return;
  const { name, schedule, prompt, timezone, once, continueInSession, permissionLevel } =
    value as Record<string, unknown>;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 512 ||
    typeof schedule !== "string" ||
    !schedule.trim() ||
    schedule.length > 512 ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    prompt.length > 4096 ||
    (timezone !== undefined &&
      (typeof timezone !== "string" || !timezone || timezone.length > 128)) ||
    (once !== undefined && typeof once !== "boolean") ||
    (continueInSession !== undefined && typeof continueInSession !== "boolean") ||
    (permissionLevel !== undefined &&
      permissionLevel !== "read-only" &&
      permissionLevel !== "workspace-write" &&
      permissionLevel !== "full")
  )
    return;
  return {
    name,
    schedule,
    prompt,
    timezone: timezone ?? "UTC",
    once: once ?? false,
    continueInSession: continueInSession ?? false,
    permissionLevel: permissionLevel ?? "read-only",
  };
}
