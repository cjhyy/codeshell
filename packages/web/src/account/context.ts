import { accountPublicOrigin } from "./features.js";

export interface AccountPreferences {
  themeMode?: "light" | "dark" | "system";
  uiLanguage?: "zh" | "en";
}
export type PreferencePatch = { [K in keyof AccountPreferences]?: AccountPreferences[K] | null };
export interface AccountContextSubject {
  accountOrigin: string;
  accountId: string;
}
export type PreferenceModule =
  | { status: "ready"; revision: string; data: AccountPreferences }
  | { status: "reset"; revision: string }
  | { status: "unavailable"; revision: string; reason: string };
export const PREFERENCE_MODULE = "codeshell.ui.preferences";
export const PREFERENCE_PATH = "/context/modules/" + PREFERENCE_MODULE;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
export function validContextRevision(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function parsePreferenceModule(raw: unknown): PreferenceModule | undefined {
  const view = record(raw);
  if (
    !view ||
    view.schemaVersion !== 1 ||
    record(view.scope)?.kind !== "account" ||
    !validContextRevision(view.revision)
  )
    return;
  const { revision } = view;
  if (view.status === "reset" && !("data" in view)) return { status: "reset", revision };
  if (
    view.status === "unavailable" &&
    !("data" in view) &&
    typeof view.reason === "string" &&
    /^[a-z0-9_]{1,80}$/.test(view.reason)
  )
    return { status: "unavailable", revision, reason: view.reason };
  const data = record(view.data);
  if (
    view.status !== "ready" ||
    !data ||
    Object.keys(data).some((key) => key !== "themeMode" && key !== "uiLanguage")
  )
    return;
  const { themeMode, uiLanguage } = data;
  if (
    themeMode !== undefined &&
    themeMode !== "light" &&
    themeMode !== "dark" &&
    themeMode !== "system"
  )
    return;
  if (uiLanguage !== undefined && uiLanguage !== "zh" && uiLanguage !== "en") return;
  return {
    status: "ready",
    revision,
    data: { ...(themeMode && { themeMode }), ...(uiLanguage && { uiLanguage }) },
  };
}

export function parseAccountContext(raw: unknown, expected: AccountContextSubject) {
  const value = record(raw),
    subject = record(value?.subject),
    modules = record(value?.modules);
  if (
    !value ||
    value.version !== 1 ||
    !validContextRevision(value.contextRevision) ||
    !accountPublicOrigin(expected.accountOrigin) ||
    !subject ||
    subject.accountOrigin !== expected.accountOrigin ||
    subject.accountId !== expected.accountId ||
    !modules
  )
    throw new Error("账号上下文与当前会话不匹配。");
  return {
    revision: value.contextRevision,
    preferences: parsePreferenceModule(modules[PREFERENCE_MODULE]),
  };
}

export function mergePreferencePatch(
  base: AccountPreferences,
  remote: AccountPreferences,
  patch: PreferencePatch,
): PreferencePatch | undefined {
  const next: PreferencePatch = {};
  for (const key of ["themeMode", "uiLanguage"] as const) {
    if (!Object.hasOwn(patch, key)) continue;
    if ((patch[key] ?? undefined) === remote[key]) continue;
    if (base[key] !== remote[key]) return;
    if (key === "themeMode") next.themeMode = patch.themeMode;
    else next.uiLanguage = patch.uiLanguage;
  }
  return next;
}

/** Only the account-context transport uses the larger, independently bounded response. */
export async function readAccountContextJson(response: Response): Promise<unknown> {
  const limit = 128 * 1024;
  const length = response.headers.get("content-length");
  if ((length !== null && Number(length) > limit) || !response.body) {
    await response.body?.cancel();
    throw new Error("账号上下文大小无效。");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error("账号上下文超出大小限制。");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}
