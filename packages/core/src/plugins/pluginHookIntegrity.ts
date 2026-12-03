import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { pluginContentState, type InstallRecordOptions } from "./pluginTreeDigest.js";
import type { PluginInstallEntry, StoredPluginHookReview } from "./types.js";

import { literalPluginHookPaths } from "./pluginHookCommand.js";

export type PluginHookDiagnostic =
  | { rawEvent: string; reason: "unsupported-event" }
  | { rawEvent: string; reason: "unsupported-type"; hookType: string }
  | { rawEvent: string; reason: "missing-file"; path: string };

const DIGEST_DOMAIN = "codeshell-plugin-hooks-v1";
const ABSENT_HOOKS = "<absent>";
const INVALID_HOOKS = "<invalid>";

/** Hard limits for one canonical plugin hook definition. */
export const MAX_PLUGIN_HOOK_FILE_BYTES = 1_048_576;
export const MAX_PLUGIN_HOOK_EVENTS = 32;
export const MAX_PLUGIN_HOOK_GROUPS = 128;
export const MAX_PLUGIN_HOOK_COMMANDS = 256;
export const MAX_PLUGIN_HOOK_EVENT_NAME_LENGTH = 128;
export const MAX_PLUGIN_HOOK_COMMAND_LENGTH = 32_768;
export const MAX_PLUGIN_HOOK_MATCHER_LENGTH = 4_096;
export const MAX_PLUGIN_HOOK_TIMEOUT_MS = 600_000;
export const MAX_PLUGIN_HOOK_REVIEW_COMMAND_LENGTH = 4_096;

export const SUPPORTED_PLUGIN_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "Notification",
  "Stop",
  "SubagentStop",
] as const;

export type SupportedPluginHookEvent = (typeof SUPPORTED_PLUGIN_HOOK_EVENTS)[number];

export interface ParsedPluginCommandHook {
  missingFiles?: string[];
  command: string;
  async?: boolean;
  timeoutMs?: number;
}

export interface ParsedPluginHookGroup {
  matcher?: string;
  hooks: ParsedPluginCommandHook[];
}

export interface ParsedPluginHooksDefinition {
  hooks: Partial<Record<SupportedPluginHookEvent, ParsedPluginHookGroup[]>>;
}

export interface PluginHooksSnapshot {
  state: "absent" | "valid" | "invalid";
  digest: string;
  definition: ParsedPluginHooksDefinition | null;
  hasExecutableHooks: boolean;
  diagnostics?: PluginHookDiagnostic[];
  error?: string;
}

export type PluginHookApprovalState = "approved" | "pending" | "none";

const SUPPORTED_EVENT_SET = new Set<string>(SUPPORTED_PLUGIN_HOOK_EVENTS);

function digestHooks(payload: Buffer | string): string {
  return createHash("sha256").update(DIGEST_DOMAIN).update("\0").update(payload).digest("hex");
}

function invalidSnapshot(error: string): PluginHooksSnapshot {
  return {
    state: "invalid",
    digest: digestHooks(INVALID_HOOKS),
    definition: null,
    hasExecutableHooks: false,
    error,
  };
}

function absentSnapshot(): PluginHooksSnapshot {
  return {
    state: "absent",
    digest: digestHooks(ABSENT_HOOKS),
    definition: null,
    hasExecutableHooks: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function pathIsWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readBoundedRegularFile(installPath: string): Buffer | null | Error {
  const hooksDir = join(installPath, "hooks");
  const hooksPath = join(hooksDir, "hooks.json");

  let rootReal: string;
  try {
    const rootStat = lstatSync(installPath);
    if (!rootStat.isDirectory()) return new Error("plugin install path is not a directory");
    rootReal = realpathSync(installPath);
  } catch (error) {
    return isMissingFileError(error) ? null : (error as Error);
  }

  try {
    const hooksDirStat = lstatSync(hooksDir);
    if (hooksDirStat.isSymbolicLink() || !hooksDirStat.isDirectory()) {
      return new Error("canonical hooks directory must be a regular directory");
    }
  } catch (error) {
    return isMissingFileError(error) ? null : (error as Error);
  }

  let pathStat: Stats;
  try {
    pathStat = lstatSync(hooksPath);
  } catch (error) {
    return isMissingFileError(error) ? null : (error as Error);
  }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    return new Error("canonical hooks file must be a regular file");
  }
  if (pathStat.size > MAX_PLUGIN_HOOK_FILE_BYTES) {
    return new Error(`canonical hooks file exceeds ${MAX_PLUGIN_HOOK_FILE_BYTES} bytes`);
  }

  let targetReal: string;
  try {
    targetReal = realpathSync(hooksPath);
  } catch (error) {
    return error as Error;
  }
  if (!pathIsWithin(rootReal, targetReal)) {
    return new Error("canonical hooks file escapes the plugin install path");
  }

  let fd: number | undefined;
  try {
    fd = openSync(hooksPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const openedStat = fstatSync(fd);
    if (!openedStat.isFile()) return new Error("canonical hooks file must be a regular file");
    if (openedStat.dev !== pathStat.dev || openedStat.ino !== pathStat.ino) {
      return new Error("canonical hooks file changed while being opened");
    }
    if (openedStat.size > MAX_PLUGIN_HOOK_FILE_BYTES) {
      return new Error(`canonical hooks file exceeds ${MAX_PLUGIN_HOOK_FILE_BYTES} bytes`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const remaining = MAX_PLUGIN_HOOK_FILE_BYTES + 1 - total;
      if (remaining <= 0) {
        return new Error(`canonical hooks file exceeds ${MAX_PLUGIN_HOOK_FILE_BYTES} bytes`);
      }
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_PLUGIN_HOOK_FILE_BYTES) {
        return new Error(`canonical hooks file exceeds ${MAX_PLUGIN_HOOK_FILE_BYTES} bytes`);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    return error as Error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseHooksDefinition(
  bytes: Buffer,
  installPath: string,
  diagnostics: PluginHookDiagnostic[],
): ParsedPluginHooksDefinition {
  const checked = new Map<string, boolean>();
  const root = realpathSync(installPath);
  function isMissing(path: string): boolean {
    const cached = checked.get(path);
    if (cached !== undefined) return cached;
    let missing = true;
    const target = root + sep + path;
    if (pathIsWithin(root, target)) {
      try {
        missing = !pathIsWithin(root, realpathSync.native(target));
      } catch {
        /* Missing, unreadable or dangling. */
      }
    }
    checked.set(path, missing);
    return missing;
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      `invalid hooks JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isRecord(value)) throw new Error("hooks document must be an object");

  const rawHooks = value.hooks;
  if (rawHooks === undefined) return { hooks: {} };
  if (!isRecord(rawHooks)) throw new Error("hooks must be an object");

  const events = Object.entries(rawHooks);
  if (events.length > MAX_PLUGIN_HOOK_EVENTS) {
    throw new Error(`hooks define more than ${MAX_PLUGIN_HOOK_EVENTS} events`);
  }

  const parsed: ParsedPluginHooksDefinition = { hooks: {} };
  let groupCount = 0;
  let commandCount = 0;

  for (const [eventName, rawGroups] of events) {
    if (eventName.length === 0 || eventName.length > MAX_PLUGIN_HOOK_EVENT_NAME_LENGTH) {
      throw new Error(
        `hook event names must contain 1-${MAX_PLUGIN_HOOK_EVENT_NAME_LENGTH} characters`,
      );
    }
    if (!Array.isArray(rawGroups)) {
      throw new Error(`hook event "${eventName}" must be an array`);
    }
    groupCount += rawGroups.length;
    if (groupCount > MAX_PLUGIN_HOOK_GROUPS) {
      throw new Error(`hooks define more than ${MAX_PLUGIN_HOOK_GROUPS} groups`);
    }

    const supported = SUPPORTED_EVENT_SET.has(eventName);
    if (!supported) diagnostics.push({ rawEvent: eventName, reason: "unsupported-event" });
    const parsedGroups: ParsedPluginHookGroup[] = [];
    for (const rawGroup of rawGroups) {
      if (!isRecord(rawGroup)) throw new Error(`hook group for "${eventName}" must be an object`);

      const matcher = rawGroup.matcher;
      if (matcher !== undefined) {
        if (typeof matcher !== "string") {
          throw new Error(`hook matcher for "${eventName}" must be a string`);
        }
        if (matcher.length > MAX_PLUGIN_HOOK_MATCHER_LENGTH) {
          throw new Error(
            `hook matcher for "${eventName}" exceeds ${MAX_PLUGIN_HOOK_MATCHER_LENGTH} characters`,
          );
        }
        try {
          new RegExp(matcher);
        } catch {
          throw new Error(`hook matcher for "${eventName}" is not a valid regular expression`);
        }
      }

      const rawCommands = rawGroup.hooks;
      if (rawCommands !== undefined && !Array.isArray(rawCommands)) {
        throw new Error(`hook commands for "${eventName}" must be an array`);
      }
      const commands = rawCommands ?? [];
      commandCount += commands.length;
      if (commandCount > MAX_PLUGIN_HOOK_COMMANDS) {
        throw new Error(`hooks define more than ${MAX_PLUGIN_HOOK_COMMANDS} commands`);
      }

      const parsedCommands: ParsedPluginCommandHook[] = [];
      for (const rawCommand of commands) {
        if (!isRecord(rawCommand)) {
          throw new Error(`hook command for "${eventName}" must be an object`);
        }
        if (rawCommand.type !== "command") {
          if (supported)
            diagnostics.push({
              rawEvent: eventName,
              reason: "unsupported-type",
              hookType:
                typeof rawCommand.type === "string"
                  ? rawCommand.type.slice(0, 128)
                  : "(unspecified)",
            });
          continue;
        }

        const command = rawCommand.command;
        if (typeof command !== "string") {
          throw new Error(`command hook for "${eventName}" must include a string command`);
        }
        if (command.length > MAX_PLUGIN_HOOK_COMMAND_LENGTH) {
          throw new Error(
            `command hook for "${eventName}" exceeds ${MAX_PLUGIN_HOOK_COMMAND_LENGTH} characters`,
          );
        }
        if (rawCommand.async !== undefined && typeof rawCommand.async !== "boolean") {
          throw new Error(`command hook async flag for "${eventName}" must be boolean`);
        }
        const timeoutMs = rawCommand.timeout_ms;
        if (
          timeoutMs !== undefined &&
          (typeof timeoutMs !== "number" ||
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 1 ||
            timeoutMs > MAX_PLUGIN_HOOK_TIMEOUT_MS)
        ) {
          throw new Error(
            `command hook timeout for "${eventName}" must be an integer between 1 and ${MAX_PLUGIN_HOOK_TIMEOUT_MS}`,
          );
        }

        if (supported && command.trim().length > 0) {
          const missingFiles = literalPluginHookPaths(command).filter(isMissing);
          for (const path of missingFiles)
            diagnostics.push({ rawEvent: eventName, reason: "missing-file", path });
          parsedCommands.push({
            command,
            ...(missingFiles.length ? { missingFiles } : {}),
            ...(rawCommand.async === undefined ? {} : { async: rawCommand.async }),
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          });
        }
      }

      if (supported) {
        parsedGroups.push({
          ...(matcher === undefined ? {} : { matcher: matcher as string }),
          hooks: parsedCommands,
        });
      }
    }

    if (supported) {
      parsed.hooks[eventName as SupportedPluginHookEvent] = parsedGroups;
    }
  }

  return parsed;
}

/**
 * Securely read and parse the one canonical hook file. All digest, approval,
 * listing, and runtime decisions consume this snapshot so malformed or
 * replaced files cannot be interpreted differently by separate code paths.
 */
export function inspectPluginHooks(installPath: string): PluginHooksSnapshot {
  const bytes = readBoundedRegularFile(installPath);
  if (bytes === null) return absentSnapshot();
  if (bytes instanceof Error) return invalidSnapshot(bytes.message);

  try {
    const diagnostics: PluginHookDiagnostic[] = [];
    const definition = parseHooksDefinition(bytes, installPath, diagnostics);
    return {
      state: "valid",
      digest: digestHooks(bytes),
      ...(diagnostics.length ? { diagnostics } : {}),
      definition,
      hasExecutableHooks: Object.values(definition.hooks).some((groups) =>
        groups?.some((group) => group.hooks.length > 0),
      ),
    };
  } catch (error) {
    return invalidSnapshot(error instanceof Error ? error.message : String(error));
  }
}

export interface PluginHookDiagnostics {
  hookDiagnostics?: PluginHookDiagnostic[];
}

export function pluginHookDiagnostics(installPath: string): PluginHookDiagnostics {
  const { diagnostics } = inspectPluginHooks(installPath);
  return diagnostics ? { hookDiagnostics: diagnostics } : {};
}

/**
 * Digest the exact canonical hooks file after it passes the bounded parser.
 * Valid and absent definitions preserve the existing v1 digest contract;
 * every invalid definition shares a fail-closed sentinel digest.
 */
export function pluginHooksDigest(installPath: string): string {
  return inspectPluginHooks(installPath).digest;
}

/** Whether the bounded canonical definition currently contains an executable command hook. */
export function pluginHasExecutableHooks(installPath: string): boolean {
  return inspectPluginHooks(installPath).hasExecutableHooks;
}

function reviewCommand(
  command: string,
): Pick<StoredPluginHookReview, "command" | "commandDigest" | "commandTruncated"> {
  const truncated = command.length > MAX_PLUGIN_HOOK_REVIEW_COMMAND_LENGTH;
  return {
    command: truncated
      ? `${command.slice(0, MAX_PLUGIN_HOOK_REVIEW_COMMAND_LENGTH - 1)}…`
      : command,
    commandDigest: createHash("sha256").update(command).digest("hex"),
    ...(truncated ? { commandTruncated: true } : {}),
  };
}

/** Build bounded, non-executable review metadata from one validated snapshot. */
export function pluginHookReviewSnapshot(snapshot: PluginHooksSnapshot): StoredPluginHookReview[] {
  if (!snapshot.definition) return [];
  const out: StoredPluginHookReview[] = [];
  for (const rawEvent of Object.keys(snapshot.definition.hooks) as SupportedPluginHookEvent[]) {
    for (const group of snapshot.definition.hooks[rawEvent] ?? []) {
      for (const hook of group.hooks) {
        out.push({
          rawEvent,
          ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
          ...reviewCommand(hook.command),
          ...(hook.async === undefined ? {} : { async: hook.async }),
          ...(hook.timeoutMs === undefined ? {} : { timeoutMs: hook.timeoutMs }),
        });
      }
    }
  }
  return out;
}

/**
 * Runtime trust state for one installed plugin's command hooks. Only
 * `approved` runs. Approval covers the plugin as it was installed: its
 * declaration and every byte of its tree, recorded at install/update. The
 * hooks that run are the ones on disk now; local edits after approval are the
 * user's own and do not withdraw it.
 *
 * Entries recorded before whole-tree approval existed have no content digest.
 * They are `pending`, including the ones approved under the declaration-only
 * rule: that approval never covered the scripts. Invalid definitions are
 * hook-free regardless of what the record says.
 */
export function pluginHookApprovalState(
  entry: PluginInstallEntry,
  snapshot: PluginHooksSnapshot = inspectPluginHooks(entry.installPath),
): PluginHookApprovalState {
  if (!snapshot.hasExecutableHooks) return "none";
  if (!entry.hookDigest || !entry.contentDigest) return "pending";
  return pluginContentState(entry) === "approved" && entry.approvedHookDigest === entry.hookDigest
    ? "approved"
    : "pending";
}

/**
 * Integrity fields written at install/update. Hook-free packages approve the
 * absent-hooks digest automatically; executable hooks require explicit trust.
 * A previously approved identical digest remains approved across an update,
 * and with `keepApprovals` (bytes from the user's own directory) any previous
 * approval does. The review baseline stays what the user last looked at.
 */
export function pluginHookInstallRecord(
  installPath: string,
  previousEntries: PluginInstallEntry[] = [],
  options: InstallRecordOptions = {},
): Pick<PluginInstallEntry, "hookDigest" | "approvedHookDigest" | "approvedHookSnapshot"> {
  const snapshot = inspectPluginHooks(installPath);
  const wasApproved = (entry: PluginInstallEntry) =>
    entry.hookDigest !== undefined && entry.approvedHookDigest === entry.hookDigest;
  const identicalApproved = previousEntries.some(
    (entry) => entry.hookDigest === snapshot.digest && wasApproved(entry),
  );
  const carried = options.keepApprovals === true && previousEntries.some(wasApproved);
  const previousReview = previousEntries.find(
    (entry) => wasApproved(entry) && entry.approvedHookSnapshot !== undefined,
  )?.approvedHookSnapshot;
  const valid = snapshot.state !== "invalid";
  // A new baseline only when nothing new is being carried over unseen.
  const reviewed = valid && (!snapshot.hasExecutableHooks || identicalApproved);
  const approved = reviewed || (valid && carried);
  return {
    hookDigest: snapshot.digest,
    ...(approved ? { approvedHookDigest: snapshot.digest } : {}),
    ...(reviewed
      ? { approvedHookSnapshot: pluginHookReviewSnapshot(snapshot) }
      : previousReview
        ? { approvedHookSnapshot: previousReview }
        : {}),
  };
}
