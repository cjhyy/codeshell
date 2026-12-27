/**
 * Read/write ~/.code-shell/plugins/installed_plugins.json (V2 format).
 * Reads the Claude Code-compatible V2 shape plus optional CodeShell integrity
 * fields on each install entry.
 */

import { readBoundedRegularFile } from "../utils/bounded-file.js";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type {
  InstalledPluginsV2,
  PluginInstallEntry,
  StoredNativePluginSurface,
  StoredPluginHookReview,
} from "./types.js";
import { mutateJsonFile } from "../utils/file-mutex.js";
import { readInstalledPluginSnapshot } from "./installedPluginSnapshot.js";
import { isNativePanelCapability } from "./native/panel-capabilities.js";

const MAX_PLUGIN_KEYS = 2_048;
const MAX_INSTALLS_PER_KEY = 16;
const MAX_KEY_LENGTH = 256;
const MAX_PATH_LENGTH = 4_096;
const MAX_METADATA_LENGTH = 512;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const MAX_HOOK_REVIEW_ITEMS = 256;
const MAX_HOOK_REVIEW_COMMAND_LENGTH = 4_096;
const MAX_HOOK_REVIEW_MATCHER_LENGTH = 4_096;
const MAX_INSTALLED_PLUGINS_FILE_BYTES = 16 * 1024 * 1024;

function userHome(): string {
  return process.env.HOME ?? homedir();
}

export function installedPluginsPath(): string {
  return join(userHome(), ".code-shell", "plugins", "installed_plugins.json");
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !value.includes("\0")
    ? value
    : undefined;
}

function hookReviewItemOf(value: unknown): StoredPluginHookReview | undefined {
  const raw = recordOf(value);
  if (!raw) return undefined;
  const rawEvent = boundedString(raw.rawEvent, 128);
  const command = boundedString(raw.command, MAX_HOOK_REVIEW_COMMAND_LENGTH);
  const commandDigest =
    typeof raw.commandDigest === "string" && DIGEST_RE.test(raw.commandDigest)
      ? raw.commandDigest
      : undefined;
  if (!rawEvent || !command || !commandDigest) return undefined;
  const matcher =
    raw.matcher === undefined
      ? undefined
      : boundedString(raw.matcher, MAX_HOOK_REVIEW_MATCHER_LENGTH);
  if (raw.matcher !== undefined && matcher === undefined) return undefined;
  if (raw.commandTruncated !== undefined && typeof raw.commandTruncated !== "boolean") {
    return undefined;
  }
  if (raw.async !== undefined && typeof raw.async !== "boolean") return undefined;
  const timeoutMs =
    raw.timeoutMs === undefined ||
    (typeof raw.timeoutMs === "number" &&
      Number.isSafeInteger(raw.timeoutMs) &&
      raw.timeoutMs >= 1 &&
      raw.timeoutMs <= 600_000)
      ? (raw.timeoutMs as number | undefined)
      : null;
  if (timeoutMs === null) return undefined;
  return {
    rawEvent,
    ...(matcher === undefined ? {} : { matcher }),
    command,
    commandDigest,
    ...(raw.commandTruncated === true ? { commandTruncated: true } : {}),
    ...(raw.async === undefined ? {} : { async: raw.async }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function installEntryOf(value: unknown): PluginInstallEntry | undefined {
  const raw = recordOf(value);
  if (!raw || raw.scope !== "user") return undefined;
  const installPath = boundedString(raw.installPath, MAX_PATH_LENGTH);
  const version = boundedString(raw.version, MAX_METADATA_LENGTH);
  const installedAt = boundedString(raw.installedAt, MAX_METADATA_LENGTH);
  const lastUpdated = boundedString(raw.lastUpdated, MAX_METADATA_LENGTH);
  if (!installPath || !version || !installedAt || !lastUpdated) return undefined;

  const entry: PluginInstallEntry = {
    scope: "user",
    installPath,
    version,
    installedAt,
    lastUpdated,
  };
  const gitCommitSha = boundedString(raw.gitCommitSha, MAX_METADATA_LENGTH);
  if (gitCommitSha) entry.gitCommitSha = gitCommitSha;
  for (const field of [
    "hookDigest",
    "approvedHookDigest",
    "mcpDigest",
    "approvedMcpDigest",
    "contentDigest",
    "approvedContentDigest",
    "approvedNativeDigest",
    "approvedNativeNotificationDigest",
    "approvedNativeExternalDigest",
    "approvedNativeAutomationDigest",
    "approvedNativeToolCallDigest",
    "approvedNativeModelDigest",
    "approvedNativeSessionReadDigest",
    "approvedNativeEventsDigest",
    "approvedNativeSessionInjectionDigest",
  ] as const) {
    const digest = raw[field];
    if (typeof digest === "string" && DIGEST_RE.test(digest)) entry[field] = digest;
  }
  const panelGrants = Object.entries(recordOf(raw.approvedNativePanelGrants) ?? {})
    .filter((grant): grant is [string, string] => {
      const [key, digest] = grant;
      return isNativePanelCapability(key) && typeof digest === "string" && DIGEST_RE.test(digest);
    })
    .slice(0, 32);
  if (panelGrants.length) entry.approvedNativePanelGrants = Object.fromEntries(panelGrants);
  if (
    Array.isArray(raw.approvedHookSnapshot) &&
    raw.approvedHookSnapshot.length <= MAX_HOOK_REVIEW_ITEMS
  ) {
    const snapshot = raw.approvedHookSnapshot
      .map((item) => hookReviewItemOf(item))
      .filter((item): item is StoredPluginHookReview => item !== undefined);
    if (snapshot.length === raw.approvedHookSnapshot.length) entry.approvedHookSnapshot = snapshot;
  }
  const surface = nativeSurfaceOf(raw.approvedNativeSurface);
  if (surface) entry.approvedNativeSurface = surface;
  return entry;
}

const NATIVE_SURFACE_LISTS = [
  "hooks",
  "tools",
  "presets",
  "promptSections",
  "context",
  "coreCapabilities",
  "hostCapabilities",
] as const;

/** Display metadata only; a malformed one is dropped rather than failing the registry. */
function nativeSurfaceOf(value: unknown): StoredNativePluginSurface | undefined {
  const raw = recordOf(value);
  if (!raw || typeof raw.apiVersion !== "number" || !Number.isSafeInteger(raw.apiVersion)) {
    return undefined;
  }
  if (typeof raw.background !== "boolean") return undefined;
  const lists = {} as Record<(typeof NATIVE_SURFACE_LISTS)[number], string[]>;
  for (const list of NATIVE_SURFACE_LISTS) {
    const items = raw[list];
    if (!Array.isArray(items) || items.length > 64) return undefined;
    if (
      !items.every(
        (item) =>
          boundedString(item, 64) !== undefined ||
          (list === "hostCapabilities" &&
            typeof item === "string" &&
            isNativePanelCapability(item)),
      )
    )
      return undefined;
    lists[list] = [...(items as string[])];
  }
  const companionPanel = boundedString(raw.companionPanel, 64);
  return {
    apiVersion: raw.apiVersion,
    hooks: lists.hooks,
    tools: lists.tools,
    presets: lists.presets,
    promptSections: lists.promptSections,
    context: lists.context,
    background: raw.background,
    coreCapabilities: lists.coreCapabilities,
    hostCapabilities: lists.hostCapabilities,
    ...(companionPanel ? { companionPanel } : {}),
  };
}

function isInstallList(key: string, value: unknown): value is unknown[] {
  return (
    key.length > 0 &&
    key.length <= MAX_KEY_LENGTH &&
    !key.includes("\0") &&
    Array.isArray(value) &&
    value.length <= MAX_INSTALLS_PER_KEY
  );
}

function registryOf(value: unknown): InstalledPluginsV2 | undefined {
  const raw = recordOf(value);
  const plugins = recordOf(raw?.plugins);
  if (raw?.version !== 2 || !plugins) return undefined;
  const entries = Object.entries(plugins);
  if (entries.length > MAX_PLUGIN_KEYS) return undefined;

  const normalized: InstalledPluginsV2 = { version: 2, plugins: {} };
  for (const [key, value] of entries) {
    if (!isInstallList(key, value)) continue;
    const installs = value
      .map((entry) => installEntryOf(entry))
      .filter((entry): entry is PluginInstallEntry => entry !== undefined);
    if (installs.length > 0) normalized.plugins[key] = installs;
  }
  return normalized;
}

/**
 * `data` plus the saved rows it lacks because this version cannot read them.
 * A value that is not even a list of installs gives way to a new install.
 */
function withUnread(saved: unknown, data: InstalledPluginsV2): object {
  const registry = recordOf(saved);
  const plugins: Record<string, unknown> = Object.assign(Object.create(null), data.plugins);
  for (const [key, value] of Object.entries(recordOf(registry?.plugins) ?? {})) {
    if (!isInstallList(key, value)) {
      plugins[key] ??= value;
      continue;
    }
    const unread = value.filter((entry) => !installEntryOf(entry));
    if (!unread.length) continue;
    const list = [...unread, ...((plugins[key] as PluginInstallEntry[] | undefined) ?? [])];
    if (list.length > MAX_INSTALLS_PER_KEY) throw new Error("too many plugin installs for key");
    plugins[key] = list;
  }
  if (Object.keys(plugins).length > MAX_PLUGIN_KEYS) throw new Error("too many installed plugins");
  return { ...registry, version: 2, plugins };
}

/** The registry as this process last read it. */
let lastRead: { path: string; text: string } | undefined;

/** Undefined when the registry cannot be read. Without a file, nothing is installed. */
export function tryReadInstalledPlugins(): InstalledPluginsV2 | undefined {
  const path = installedPluginsPath();
  try {
    const text = readBoundedRegularFile(path, MAX_INSTALLED_PLUGINS_FILE_BYTES).toString("utf8");
    const parsed = registryOf(JSON.parse(text));
    if (parsed) lastRead = { path, text };
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    lastRead = undefined;
    return { version: 2, plugins: {} };
  }
}

/** What is installed, or nothing while the registry cannot be read. */
export function readInstalledPlugins(): InstalledPluginsV2 {
  return tryReadInstalledPlugins() ?? { version: 2, plugins: {} };
}

/**
 * What is installed, as far as this process knows. While the registry cannot be
 * read, that is what it last read, and undefined when it never could. For what
 * must not end because of a failed read, such as a hook that guards tool calls.
 */
export function readKnownPlugins(): InstalledPluginsV2 | undefined {
  const current = tryReadInstalledPlugins();
  if (current || lastRead?.path !== installedPluginsPath()) return current;
  return registryOf(JSON.parse(lastRead.text));
}

/**
 * The directories each install key points to, those of entries this version
 * cannot use included ("" when an entry names none). Undefined when the
 * registry cannot be read, which says nothing about what is installed.
 */
export function readRegisteredPluginPaths(): Map<string, string[]> | undefined {
  try {
    const bytes = readBoundedRegularFile(installedPluginsPath(), MAX_INSTALLED_PLUGINS_FILE_BYTES);
    const raw = recordOf(JSON.parse(bytes.toString("utf8")));
    const plugins = recordOf(raw?.plugins);
    if (raw?.version !== 2 || !plugins) return undefined;
    return new Map(
      Object.entries(plugins).map(([key, entries]) => [
        key,
        (Array.isArray(entries) ? entries : [undefined]).map((entry) => {
          const path = recordOf(entry)?.installPath;
          return typeof path === "string" ? path : "";
        }),
      ]),
    );
  } catch {
    return undefined;
  }
}

/** Host Hook provenance comes from one stable bounded RAW registry read. */
export function readInstalledPluginsForHookHost():
  | { data: InstalledPluginsV2; identity: string }
  | undefined {
  try {
    const snapshot = readInstalledPluginSnapshot(installedPluginsPath());
    const data = registryOf(JSON.parse(snapshot.content));
    if (data) return { data, identity: snapshot.identity };
  } catch {
    // Ordinary loaders keep their legacy behavior; no resource origin is issued.
  }
  return undefined;
}

export function writeInstalledPlugins(data: InstalledPluginsV2): void {
  const path = installedPluginsPath();
  const normalized = registryOf(data);
  if (!normalized) throw new Error("invalid installed plugins registry");
  mutateInstalledPlugins(() => ({ value: normalized }));
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

export function mutateInstalledPlugins<R>(
  mutation: (current: InstalledPluginsV2) => { value?: InstalledPluginsV2; result?: R },
): R | undefined {
  let saved: unknown;
  return mutateJsonFile<InstalledPluginsV2, R>(installedPluginsPath(), {
    parse: (raw) => {
      if (raw === undefined) return { version: 2, plugins: {} };
      saved = JSON.parse(raw);
      const parsed = registryOf(saved);
      if (!parsed) throw new Error("installed plugins registry is corrupt");
      return parsed;
    },
    serialize: (value) => `${JSON.stringify(withUnread(saved, value), null, 2)}\n`,
    mutation,
    mode: 0o600,
    maxBytes: MAX_INSTALLED_PLUGINS_FILE_BYTES,
  });
}

function assertInstallKey(key: string): void {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH || key.includes("\0")) {
    throw new Error("invalid plugin install key");
  }
}

/**
 * Append an install entry for `<plugin>@<marketplace>`. Multiple entries
 * for the same key are allowed (different scopes); MVP only writes scope:"user".
 */
export function appendInstallEntry(key: string, entry: PluginInstallEntry): void {
  assertInstallKey(key);
  const normalized = installEntryOf(entry);
  if (!normalized) throw new Error("invalid plugin install entry");
  mutateInstalledPlugins((data) => {
    const list = [...(data.plugins[key] ?? [])];
    if (list.length >= MAX_INSTALLS_PER_KEY) throw new Error("too many plugin installs for key");
    list.push(normalized);
    data.plugins[key] = list;
    return { value: data };
  });
}

/**
 * Leave `key` with one entry, in a single write. `next` sees the entries it
 * replaces as they are at that moment, and can refuse by throwing.
 */
export function replaceInstallEntries(
  key: string,
  next: (previous: PluginInstallEntry[]) => PluginInstallEntry,
): PluginInstallEntry {
  assertInstallKey(key);
  return mutateInstalledPlugins((data) => {
    const entry = installEntryOf(next(data.plugins[key] ?? []));
    if (!entry) throw new Error("invalid plugin install entry");
    data.plugins[key] = [entry];
    return { value: data, result: entry };
  })!;
}

export function removeInstallEntries(key: string): boolean {
  return (
    mutateInstalledPlugins<boolean>((data) => {
      if (!Object.prototype.hasOwnProperty.call(data.plugins, key)) return { result: false };
      delete data.plugins[key];
      return { value: data, result: true };
    }) ?? false
  );
}

export function pluginInstallKey(plugin: string, marketplace: string): string {
  return `${plugin}@${marketplace}`;
}
