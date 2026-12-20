import { closeSync, existsSync, lstatSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { readBoundedUtf8Fd } from "./room-files.js";
import type { RoomMeta } from "./room-manager.js";

/**
 * The exact shape createRoom() generates: `room_<base36>_<base36>`. Anything
 * else — path separators, `..`, NUL, empty — is rejected before it can reach a
 * filesystem path, closing the room-storage traversal via client-supplied
 * event.roomId.
 */
const ROOM_ID_RE = /^room_[a-z0-9]+_[a-z0-9]+$/;

export const MAX_ROOM_META_BYTES = 64 * 1024;

function isContained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function readBoundedUtf8File(path: string, maxBytes: number): string {
  const fd = openSync(path, "r");
  try {
    return readBoundedUtf8Fd(fd, maxBytes);
  } finally {
    closeSync(fd);
  }
}

/** Room metadata names are capped at this many UTF-16 units by parseRoomMeta. */
const MAX_ROOM_NAME_LENGTH = 512;

export function validRoomModelKey(value: unknown, kind: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    value.startsWith(`${kind}/`) &&
    value.length > String(kind).length + 1 &&
    !/[\r\n\0]/.test(value)
  );
}

/**
 * Default room name: the cwd's last path segment. Windows drive and UNC paths
 * also split on backslashes. Bounded to the metadata name limit, without
 * leaving half of a surrogate pair, so the reader accepts what we write.
 */
export function defaultRoomName(cwd: string): string {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd);
  const segment =
    cwd
      .split(windows ? /[\\/]/ : "/")
      .filter(Boolean)
      .pop() ?? "room";
  if (segment.length <= MAX_ROOM_NAME_LENGTH) return segment;
  const end = /[\uD800-\uDBFF]/.test(segment[MAX_ROOM_NAME_LENGTH - 1]!)
    ? MAX_ROOM_NAME_LENGTH - 1
    : MAX_ROOM_NAME_LENGTH;
  return segment.slice(0, end);
}

export function parseRoomMeta(value: unknown, expectedId?: string): RoomMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const kind = raw.kind === "claude" ? "claude-code" : raw.kind;
  const modelKey =
    kind === "claude-code" && typeof raw.modelKey === "string" && raw.modelKey.startsWith("claude/")
      ? `claude-code/${raw.modelKey.slice(7)}`
      : raw.modelKey;
  if (kind !== "claude-code" && kind !== "codex") {
    if (expectedId) console.warn("Skipping room metadata with unknown runtime", expectedId);
    return undefined;
  }
  if (
    typeof raw.id !== "string" ||
    !isValidRoomId(raw.id) ||
    (expectedId !== undefined && raw.id !== expectedId) ||
    typeof raw.name !== "string" ||
    !raw.name ||
    raw.name.length > MAX_ROOM_NAME_LENGTH ||
    raw.name.includes("\0") ||
    typeof raw.cwd !== "string" ||
    !raw.cwd ||
    raw.cwd.length > 32_768 ||
    raw.cwd.includes("\0") ||
    (raw.permissionMode !== "default" &&
      raw.permissionMode !== "acceptEdits" &&
      raw.permissionMode !== "bypassPermissions") ||
    typeof raw.createdAt !== "number" ||
    !Number.isFinite(raw.createdAt) ||
    typeof raw.lastActiveAt !== "number" ||
    !Number.isFinite(raw.lastActiveAt) ||
    (raw.claudeSessionId !== undefined &&
      (typeof raw.claudeSessionId !== "string" ||
        raw.claudeSessionId.length > 4_096 ||
        raw.claudeSessionId.includes("\0"))) ||
    (modelKey !== undefined && !validRoomModelKey(modelKey, kind)) ||
    (raw.linkedSessionMode !== undefined && raw.linkedSessionMode !== "observe-only")
  ) {
    return undefined;
  }
  return {
    id: raw.id,
    name: raw.name,
    cwd: raw.cwd,
    kind,
    permissionMode: raw.permissionMode,
    ...(typeof modelKey === "string" ? { modelKey } : {}),
    createdAt: raw.createdAt,
    lastActiveAt: raw.lastActiveAt,
    ...(typeof raw.claudeSessionId === "string" ? { claudeSessionId: raw.claudeSessionId } : {}),
    ...(raw.linkedSessionMode === "observe-only"
      ? { linkedSessionMode: raw.linkedSessionMode }
      : {}),
  };
}

export function isValidRoomId(id: unknown): id is string {
  return typeof id === "string" && ROOM_ID_RE.test(id);
}

export class RoomMetadata {
  private readonly rootRealPath: string;
  readonly rootIdentity: string;

  constructor(private readonly rootDir: string) {
    const rootInfo = lstatSync(rootDir);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error(`invalid room storage root: ${rootDir}`);
    }
    this.rootRealPath = realpathSync(rootDir);
    this.rootIdentity = `${rootInfo.dev}:${rootInfo.ino}`;
  }

  protected assertRootUnchanged(): void {
    const info = lstatSync(this.rootDir);
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      realpathSync(this.rootDir) !== this.rootRealPath ||
      `${info.dev}:${info.ino}` !== this.rootIdentity
    ) {
      throw new Error(`invalid room storage root: ${this.rootDir}`);
    }
  }

  protected roomDir(id: string): string {
    // roomId reaches path-building from client WS events (room.open/
    // send/close all pass event.roomId straight through), so it is NOT always a
    // system-generated id — an authenticated device could send "../../etc" and
    // traverse out of rootDir. Enforce the generated shape (see createRoom:
    // `room_<base36>_<base36>`) at this single chokepoint so every path-builder
    // (metaPath/legacyInputsPath/getRoom/getMessages/open/send/close) is covered.
    if (!isValidRoomId(id)) {
      throw new Error(`invalid roomId: ${JSON.stringify(id)}`);
    }
    this.assertRootUnchanged();
    const dir = join(this.rootDir, id);
    if (existsSync(dir)) {
      const info = lstatSync(dir);
      if (
        info.isSymbolicLink() ||
        !info.isDirectory() ||
        !isContained(this.rootRealPath, realpathSync(dir))
      ) {
        throw new Error(`invalid room directory: ${dir}`);
      }
    }
    return dir;
  }
  private checkedRoomFile(id: string, name: "room.json" | "messages.jsonl"): string {
    const path = join(this.roomDir(id), name);
    if (existsSync(path)) {
      const info = lstatSync(path);
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1)
        throw new Error(`invalid room file: ${path}`);
    }
    return path;
  }
  protected metaPath(id: string): string {
    return this.checkedRoomFile(id, "room.json");
  }
  protected legacyInputsPath(id: string): string {
    return this.checkedRoomFile(id, "messages.jsonl");
  }

  getRoom(id: string): RoomMeta | undefined {
    // Invalid ids resolve to "no such room" rather than throwing, so the WS
    // event handlers (which call this first) degrade to a missing response
    // instead of crashing on a malicious roomId.
    if (!isValidRoomId(id)) return undefined;
    try {
      const p = this.metaPath(id);
      if (!existsSync(p)) return undefined;
      return parseRoomMeta(JSON.parse(readBoundedUtf8File(p, MAX_ROOM_META_BYTES)), id);
    } catch {
      return undefined;
    }
  }
}
