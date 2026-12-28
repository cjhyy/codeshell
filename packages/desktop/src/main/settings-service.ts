import { applySettingsPatch, FORBIDDEN_SETTING_KEYS } from "../shared/settings-edits.js";
/**
 * Read/write code-shell settings.json files.
 *
 * Scopes:
 *   - user:    settings.json under the active CodeShell home
 *   - project: <projectPath>/.code-shell/settings.json (when a project path is given)
 *
 * Returns null only when the file doesn't exist; updateSettings creates
 * the file (and dir) atomically via a temp + rename. A file that exists but
 * cannot be read or parsed throws, and no write replaces it.
 */

import {
  checkProjectSettingsDirectory,
  MAX_SETTINGS_BYTES,
  readSettingsJson,
} from "./settings-file.js";
import { lstatSync } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { PetNotificationSettingsSchema } from "@cjhyy/code-shell-pet/settings";
import { codeShellHome } from "@cjhyy/code-shell-core";
import {
  acquireFileLock,
  DamagedFileError,
  keepDamagedFile,
  readBoundedJsonFileAsync,
} from "@cjhyy/code-shell-core/internal";
import { normalizeWorktreeBranchPrefix } from "@cjhyy/code-shell-capability-coding/git";
import { stageFileSync } from "./staged-file.js";

export type SettingsScope = "user" | "project";

export interface SettingsLocation {
  scope: SettingsScope;
  path: string;
}


export function resolveSettingsPath(scope: SettingsScope, projectPath?: string): string {
  if (scope === "user") return path.join(codeShellHome(), "settings.json");
  if (!projectPath) throw new Error("project scope requires cwd");
  return path.join(projectPath, ".code-shell", "settings.json");
}

export async function readSettings(
  scope: SettingsScope,
  projectPath?: string,
): Promise<Record<string, unknown> | null> {
  const p = resolveSettingsPath(scope, projectPath);
  if (scope === "project") checkProjectSettingsDirectory(p);
  const raw = await readBoundedJsonFileAsync(p, MAX_SETTINGS_BYTES);
  if (raw === undefined) return null;
  const settings = parseSettings(raw);
  // Reading adds no copy: a project's settings live in its repository.
  if (!settings) throw new DamagedFileError(p, NOT_SETTINGS);
  return settings;
}

const NOT_SETTINGS = "it does not contain a JSON object";

/** Undefined when the content is not a settings object. */
function parseSettings(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed)) return sanitizeStoredSettings(parsed) as Record<string, unknown>;
  } catch {
    // Reported without the parser's message, which can quote a credential.
  }
  return undefined;
}

// Concurrency for writeSettings (a read-modify-write) is guarded at TWO levels:
//
//   1. writeChains — per-path promise chain. Serializes writes WITHIN this
//      process (rapid toggle flips, multiple BrowserWindows of one Electron
//      main). Cheap, in-memory; also means same-process writes never contend
//      for the OS lock below.
//
//   2. acquireFileLock(file) — cross-process advisory directory lock (the same
//      one CronStore uses for cron.json). This is what stops the agent WORKER
//      process — or a second Electron instance — from doing its own RMW between
//      our read and our rename and silently dropping our update. The lock is on
//      the .code-shell DIRECTORY (it always exists after mkdir; settings.json
//      may not), matching CronStore.
//
// Advisory = only writers that take this lock are mutually exclusive, so
// writeSettings MUST be the only path that writes settings.json. Do not bypass.
const writeChains = new Map<string, Promise<void>>();

/** The shared directory mutex must not be held across an async I/O boundary. */
function readSettingsForMutation(file: string, scope: SettingsScope): Record<string, unknown> | null {
  const raw = readSettingsJson(file, scope === "project");
  if (raw === undefined) return null;
  const settings = parseSettings(raw);
  if (!settings) throw keepDamagedFile(file, NOT_SETTINGS);
  return settings;
}

function writeSettingsFileAtomic(file: string, data: Record<string, unknown>): void {
  // settings.json can still contain legacy plaintext provider keys. Create
  // the staging inode exclusively and owner-only; rename preserves that mode
  // and tightens a pre-fix 0644 target without an observable chmod window.
  const serialized = JSON.stringify(data, null, 2) + "\n";
  if (Buffer.byteLength(serialized) > MAX_SETTINGS_BYTES)
    throw new Error(`settings file exceeds ${MAX_SETTINGS_BYTES} bytes`);
  const staged = stageFileSync(
    `${file}.${process.pid}.${randomUUID()}.tmp`,
    serialized,
    { mode: 0o600 },
  );
  try {
    staged.publish(file);
  } finally {
    // Only an unpublished staged file this writer created is removed; a
    // cleanup failure must not mask the original write error.
    staged.discard();
  }
}

/**
 * A repository can carry its settings folder or file as a link, for example to
 * the user's own settings. Saving through one would change that other file, or
 * replace the link with a copy of it inside the project.
 */
function assertProjectSettingsNotLinked(file: string): void {
  for (const target of [path.dirname(file), file]) {
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(
        `project settings are not saved through a link: ${target}. Replace the link with a real one, then retry.`,
      );
  }
}

export async function writeSettings(
  scope: SettingsScope,
  patch: Record<string, unknown>,
  projectPath?: string,
  commit?: () => void,
  cleanupPanel?: string,
): Promise<void> {
  if (!isPlainRecord(patch)) throw new Error("settings patch must be a plain object");
  assertSafePatch(patch);
  const notifications = isPlainRecord(patch.pet) ? patch.pet.notifications : undefined;
  if (isPlainRecord(notifications) && notifications.openHosts != null) {
    const parsed = PetNotificationSettingsSchema.safeParse({ openHosts: notifications.openHosts });
    if (!parsed.success || !parsed.data?.openHosts)
      throw new Error("Enter at most 32 valid company domains, such as git.example.com.");
  }
  const p = resolveSettingsPath(scope, projectPath);
  // Serialize per file. Tail off the previous write (ignoring its rejection so
  // one failure doesn't poison the chain) before doing our read-modify-write.
  const prev = writeChains.get(p) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => {
      // Cross-process lock around the whole RMW. Lock the dir, not the file.
      // Keep the operation synchronous: other stores in this same process
      // also synchronously take this directory lock and must not block an
      // async holder's continuation until it is mistaken for a stale owner.
      if (scope === "project") assertProjectSettingsNotLinked(p);
      if (scope === "project") checkProjectSettingsDirectory(p);
      const release = acquireFileLock(p);
      try {
        // The lock waits, so what it guards is checked again.
        if (scope === "project") assertProjectSettingsNotLinked(p);
        commit?.();
        const current = readSettingsForMutation(p, scope) ?? {};
        if (cleanupPanel && scope==="project") {
          // This path is only reachable from native panel uninstall, never renderer edits.
          if (Array.isArray(current.panelAppBindings))
            current.panelAppBindings=current.panelAppBindings.filter(id=>id!==cleanupPanel);
          if (isPlainRecord(current.panelAppOverrides)) delete current.panelAppOverrides[cleanupPanel];
        }
        const merged=applySettingsPatch(current,patch);
        normalizeWorktreeBranchPrefixIfPatched(patch, merged);
        // Unique temp name so a concurrent writer for the same file can't clobber
        // our half-written temp and produce corrupt JSON after rename.
        writeSettingsFileAtomic(p, merged);
      } finally {
        release();
      }
    });
  writeChains.set(p, next);
  try {
    await next;
  } finally {
    // Clear the chain entry once it's the tail, so the map doesn't grow.
    if (writeChains.get(p) === next) writeChains.delete(p);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Remove keys that can affect object prototypes from a legacy on-disk file. */
function sanitizeStoredSettings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeStoredSettings);
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_SETTING_KEYS.has(key)) continue;
    out[key] = sanitizeStoredSettings(child);
  }
  return out;
}

/** IPC patches are untrusted input: fail closed instead of silently changing intent. */
function assertSafePatch(value: unknown): void {
  if (Array.isArray(value)) {
    for (const child of value) assertSafePatch(child);
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_SETTING_KEYS.has(key)) {
      throw new Error(`invalid settings key: ${key}`);
    }
    assertSafePatch(child);
  }
}

function normalizeWorktreeBranchPrefixIfPatched(
  patch: Record<string, unknown>,
  merged: Record<string, unknown>,
): void {
  const patchWorktree = recordOf(patch.worktree);
  if (!patchWorktree || !Object.prototype.hasOwnProperty.call(patchWorktree, "branchPrefix")) {
    return;
  }

  const nextWorktree = recordOf(merged.worktree);
  const value = nextWorktree?.branchPrefix;
  if (typeof value !== "string") {
    throw new Error("worktree.branchPrefix must be a string");
  }
  if (!nextWorktree) {
    throw new Error("worktree must be an object");
  }

  nextWorktree.branchPrefix = normalizeWorktreeBranchPrefix(value);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
