import { closeSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  claudeSessionHomeCwd,
  findClaudeSessionFile,
  findCodexRolloutFile,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import type {
  LinkedSessionTarget,
  RoomKind,
  RoomPermissionMode,
} from "@cjhyy/code-shell-server/mobile-remote";

const MAX_CLAUDE_IDENTITY_BYTES = 256 * 1024;
/** How far back from a transcript's end the last recorded mode is looked for. */
const MAX_MODE_TAIL_BYTES = 2 * 1024 * 1024;
const SAFE_EXTERNAL_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;

export interface LinkedSessionResolverOptions {
  claudeHome?: string;
  codexHome?: string;
}

interface SessionIdentity {
  externalSessionId: string;
  cwd: string;
}

/**
 * Resolve an external session from the CLI's authoritative on-disk identity.
 * The resolver deliberately returns no transcript path or contents: callers
 * receive only the canonical kind + id + cwd tuple needed to bind a read-only
 * room. Any missing or ambiguous identity fails closed.
 */
export function resolveLinkedSessionFromDisk(
  target: Readonly<LinkedSessionTarget>,
  options: LinkedSessionResolverOptions = {},
): LinkedSessionTarget | null {
  if (!validTarget(target)) return null;
  const requestedCwd = resolve(target.cwd);
  const identity =
    target.kind === "claude-code"
      ? resolveClaudeIdentity(
          target.externalSessionId,
          requestedCwd,
          options.claudeHome ?? join(homedir(), ".claude"),
        )
      : resolveCodexIdentity(
          target.externalSessionId,
          requestedCwd,
          options.codexHome ?? join(homedir(), ".codex"),
        );
  if (!identity) return null;
  return {
    externalSessionId: identity.externalSessionId,
    cwd: resolve(identity.cwd),
    kind: target.kind,
  };
}

/**
 * The directory the CLI itself files this session under, or null when the
 * session cannot be proven. A Claude Code session moved mid-way by
 * EnterWorktree keeps its first cwd in its early records but lives, and
 * resumes, in the worktree; clients that listed it under the first cwd get the
 * worktree here. Codex rollouts are found by id and carry one cwd, so a Codex
 * session's directory is the requested one when it resolves at all. This only
 * locates: the caller must still authorize the returned directory.
 */
export function locateLinkedSessionDirectory(
  target: Readonly<LinkedSessionTarget>,
  options: LinkedSessionResolverOptions = {},
): string | null {
  if (!validTarget(target)) return null;
  const requestedCwd = resolve(target.cwd);
  if (target.kind === "codex") return resolveLinkedSessionFromDisk(target, options)?.cwd ?? null;
  const home = claudeSessionDirectory(
    target.externalSessionId,
    requestedCwd,
    options.claudeHome ?? join(homedir(), ".claude"),
  );
  return home ? resolve(home) : null;
}

/**
 * The permission mode the CLI itself last ran this session in, read from the
 * session's own record: Claude Code stamps `permissionMode` on every user
 * message, Codex writes a `turn_context` (with its sandbox) at every turn.
 * Undefined when the session is unknown or has no such record yet (only
 * `/clear`, say). Modes CodeShell does not run (plan, auto) read as default.
 */
export function readLinkedSessionMode(
  target: Readonly<LinkedSessionTarget>,
  options: LinkedSessionResolverOptions = {},
): RoomPermissionMode | undefined {
  if (!validTarget(target)) return undefined;
  const cwd = resolve(target.cwd);
  const file =
    target.kind === "claude-code"
      ? findClaudeSessionFile(
          options.claudeHome ?? join(homedir(), ".claude"),
          target.externalSessionId,
          cwd,
        )
      : findCodexRolloutFile(
          options.codexHome ?? join(homedir(), ".codex"),
          cwd,
          target.externalSessionId,
        );
  if (!file || !isRegularFile(file)) return undefined;
  const lines = readBoundedTail(file, MAX_MODE_TAIL_BYTES);
  if (!lines) return undefined;
  const marker = target.kind === "claude-code" ? '"permissionMode"' : '"turn_context"';
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes(marker)) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const mode = target.kind === "claude-code" ? claudeRecordMode(record) : codexRecordMode(record);
    if (mode) return mode;
  }
  return undefined;
}

function claudeRecordMode(record: unknown): RoomPermissionMode | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const value = (record as { permissionMode?: unknown }).permissionMode;
  if (typeof value !== "string") return undefined;
  return value === "bypassPermissions" || value === "acceptEdits" ? value : "default";
}

/** Inverse of the room's spawn mapping (codex-room-agent sandboxForMode). */
function codexRecordMode(record: unknown): RoomPermissionMode | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const { type, payload } = record as { type?: unknown; payload?: unknown };
  if (type !== "turn_context" || !payload || typeof payload !== "object") return undefined;
  const { sandbox_policy: sandbox, permission_profile: profile } = payload as {
    sandbox_policy?: { type?: unknown };
    permission_profile?: { type?: unknown };
  };
  const kind = sandbox?.type;
  if (kind === "danger-full-access") return "bypassPermissions";
  if (kind === "workspace-write") return "acceptEdits";
  if (kind === "read-only") return "default";
  return profile?.type === "disabled" ? "bypassPermissions" : undefined;
}

/** The complete lines in a file's last `maximum` bytes. */
function readBoundedTail(file: string, maximum: number): string[] | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - maximum);
    const buffer = Buffer.alloc(size - start);
    const count = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf-8", 0, count).split("\n");
    // A tail that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    return lines;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function validTarget(target: Readonly<LinkedSessionTarget>): boolean {
  return (
    SAFE_EXTERNAL_SESSION_ID.test(target.externalSessionId) &&
    typeof target.cwd === "string" &&
    target.cwd.trim() === target.cwd &&
    isAbsolute(target.cwd) &&
    validKind(target.kind)
  );
}

function validKind(kind: unknown): kind is RoomKind {
  return kind === "claude-code" || kind === "codex";
}

function resolveClaudeIdentity(
  externalSessionId: string,
  requestedCwd: string,
  claudeHome: string,
): SessionIdentity | null {
  const home = claudeSessionDirectory(externalSessionId, requestedCwd, claudeHome);
  return home && resolve(home) === requestedCwd ? { externalSessionId, cwd: home } : null;
}

/** The directory Claude files the session under, proven by its own records. */
function claudeSessionDirectory(
  externalSessionId: string,
  requestedCwd: string,
  claudeHome: string,
): string | null {
  // The folder the requested cwd encodes to holds every session that never
  // moved; a session moved by EnterWorktree is found by id in its new folder.
  const file = findClaudeSessionFile(claudeHome, externalSessionId, requestedCwd);
  if (!file) return null;
  const prefix = readBoundedPrefix(file, MAX_CLAUDE_IDENTITY_BYTES);
  if (prefix === null) return null;

  // Claude opens transcripts with records that carry no cwd (mode,
  // last-prompt, permission-mode, queue-operation, file-history-snapshot) and
  // SessionStart hook attachments that can run to several KB. The identity is
  // the first complete record that has a cwd; one cut off by the bound fails
  // closed instead of being pattern-matched.
  const record = firstRecordWithCwd(prefix, MAX_CLAUDE_IDENTITY_BYTES);
  if (!record) return null;
  const { cwd, sessionId } = record;
  if (typeof cwd !== "string" || sessionId !== externalSessionId || !isAbsolute(cwd)) return null;
  // The session's directory is the recorded cwd its folder encodes: where
  // Claude resumes it. For a session that never moved that is the first cwd.
  return claudeSessionHomeCwd(file, externalSessionId, cwd) ?? null;
}

function resolveCodexIdentity(
  externalSessionId: string,
  requestedCwd: string,
  codexHome: string,
): SessionIdentity | null {
  // The shared finder checks authoritative metadata after narrowing modern
  // UUID-named rollouts; opening one task must not read every session's prefix.
  return findCodexRolloutFile(codexHome, requestedCwd, externalSessionId)
    ? { externalSessionId, cwd: requestedCwd }
    : null;
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function readBoundedPrefix(file: string, maximum: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(maximum);
    const count = readSync(fd, buffer, 0, maximum, 0);
    return buffer.toString("utf-8", 0, count);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function firstRecordWithCwd(
  prefix: string,
  maximum: number,
): { cwd: unknown; sessionId: unknown } | null {
  const lines = prefix.split("\n");
  // Without a trailing newline the last line is complete only at EOF.
  if (Buffer.byteLength(prefix, "utf-8") >= maximum) lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const { cwd, sessionId } = record as { cwd?: unknown; sessionId?: unknown };
    if (cwd !== undefined) return { cwd, sessionId };
  }
  return null;
}
