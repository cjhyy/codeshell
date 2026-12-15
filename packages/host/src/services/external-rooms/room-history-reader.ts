import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { readSessionAttachment, SessionAttachmentRead } from "../session-attachment.js";
import type { MobileRoomAttachmentParams } from "@cjhyy/code-shell-core/session-v2";
import { isAbsolute, join, relative, sep } from "node:path";
import type { CcTranscriptSnapshot } from "@cjhyy/code-shell-core";
import {
  readBoundedUtf8Fd,
  readRoomHistoryPage,
  scanRoomHistory,
  type RoomHistoryPage,
  type RoomHistoryRequest,
} from "./room-history.js";
import type { RoomMessage, RoomMeta } from "./room-manager.js";

/**
 * The exact shape createRoom() generates: `room_<base36>_<base36>`. Anything
 * else — path separators, `..`, NUL, empty — is rejected before it can reach a
 * filesystem path, closing the room-storage traversal via client-supplied
 * event.roomId.
 */
const ROOM_ID_RE = /^room_[a-z0-9]+_[a-z0-9]+$/;

export const MAX_ROOM_META_BYTES = 64 * 1024;
export const MAX_ROOM_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_ROOM_HISTORY_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_ROOM_HISTORY_MESSAGES = 10_000;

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

export function parseRoomMessage(value: unknown): RoomMessage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.seq !== "number" ||
    !Number.isSafeInteger(raw.seq) ||
    raw.seq <= 0 ||
    typeof raw.ts !== "number" ||
    !Number.isFinite(raw.ts) ||
    (raw.from !== "user" && raw.from !== "agent" && raw.from !== "system") ||
    typeof raw.type !== "string" ||
    !raw.type ||
    raw.type.length > 128
  ) {
    return undefined;
  }
  for (const field of [
    "text",
    "tool",
    "summary",
    "reason",
    "toolId",
    "transcriptSource",
    "clientMessageId",
    "clientDeviceId",
    "clientIntentHash",
  ] as const) {
    const item = raw[field];
    if (item !== undefined && (typeof item !== "string" || item.includes("\0"))) return undefined;
  }
  if (raw.isError !== undefined && typeof raw.isError !== "boolean") return undefined;
  if (
    raw.args !== undefined &&
    (!raw.args || typeof raw.args !== "object" || Array.isArray(raw.args))
  ) {
    return undefined;
  }
  if (raw.attachments !== undefined && !Array.isArray(raw.attachments)) return undefined;
  if (raw.detail !== undefined) {
    // A bad detail reference costs only its expansion, never the message.
    const detail = sanitizeRoomItemDetailRef(raw.detail);
    const { detail: _ignored, ...rest } = raw;
    return (detail ? { ...rest, detail } : rest) as unknown as RoomMessage;
  }
  return raw as unknown as RoomMessage;
}

export function isValidRoomId(id: unknown): id is string {
  return typeof id === "string" && ROOM_ID_RE.test(id);
}

export function roomAttachmentScope(room: RoomMeta) {
  return createHash("sha256")
    .update(JSON.stringify([room.id, room.createdAt, room.cwd, room.kind, room.claudeSessionId]))
    .digest("hex");
}

/** A pinned room directory that can serve history without owning any live CLI.
 * The Host reader and the process which opened the room must agree on its root. */
export class RoomHistoryReader {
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
    // roomId reaches path-building from client WS events (room.open/history/
    // send/close all pass event.roomId straight through), so it is NOT always a
    // system-generated id — an authenticated device could send "../../etc" and
    // traverse out of rootDir. Enforce the generated shape (see createRoom:
    // `room_<base36>_<base36>`) at this single chokepoint so every path-builder
    // (metaPath/msgPath/getRoom/getMessages/open/send/close) is covered.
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
  protected msgPath(id: string): string {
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

  getMessages(id: string, sinceSeq = 0): RoomMessage[] {
    if (!isValidRoomId(id)) return [];
    const cursor = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
    let fd: number | undefined;
    try {
      const p = this.msgPath(id);
      if (!existsSync(p)) return [];
      fd = openSync(p, "r");
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - MAX_ROOM_HISTORY_SCAN_BYTES);
      const length = size - start;
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const count = readSync(fd, buffer, total, length - total, start + total);
        if (count === 0) break;
        total += count;
      }
      let window = buffer.subarray(0, total);
      if (start > 0) {
        const firstNewline = window.indexOf(0x0a);
        if (firstNewline < 0) return [];
        window = window.subarray(firstNewline + 1);
      }
      const out: RoomMessage[] = [];
      for (const line of window.toString("utf8").split("\n")) {
        if (!line.trim() || Buffer.byteLength(line, "utf8") > MAX_ROOM_MESSAGE_BYTES) continue;
        try {
          const message = parseRoomMessage(JSON.parse(line) as unknown);
          if (message && message.seq > cursor) out.push(message);
        } catch {
          /* skip malformed/torn lines */
        }
        if (out.length > MAX_ROOM_HISTORY_MESSAGES * 2) {
          out.splice(0, out.length - MAX_ROOM_HISTORY_MESSAGES);
        }
      }
      return out.slice(-MAX_ROOM_HISTORY_MESSAGES);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Seek to one Host-written line. Never scan or freeze the conversation for a thumbnail. */
  protected async withHistoryAttachment(
    load: typeof readSessionAttachment,
    ref: Omit<MobileRoomAttachmentParams, "hostId">,
    signal: AbortSignal,
  ): Promise<SessionAttachmentRead> {
    const { roomId, workspace, thread, seq, offset, attachmentId } = ref;
    const room = this.getRoom(roomId);
    if (!room || room.cwd !== workspace || (room.claudeSessionId ?? "") !== thread)
      return { status: "denied" };
    const scope = roomAttachmentScope(room);
    const missing = { status: "missing" as const };
    try {
      const path = this.msgPath(roomId);
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const before = await handle.stat();
        if (
          !before.isFile() ||
          before.nlink !== 1 ||
          offset >= before.size ||
          !Number.isSafeInteger(offset) ||
          offset < 0
        )
          return missing;
        if (offset) {
          const first = Buffer.alloc(1);
          await handle.read(first, 0, 1, offset - 1);
          if (first[0] !== 10) return missing;
        }
        const chunks: Buffer[] = [];
        for (let n = 0; n <= MAX_ROOM_MESSAGE_BYTES; ) {
          signal.throwIfAborted();
          const bytes = Buffer.alloc(Math.min(8192, MAX_ROOM_MESSAGE_BYTES + 1 - n));
          const read = await handle.read(bytes, 0, bytes.length, offset + n);
          if (!read.bytesRead) return missing;
          const part = bytes.subarray(0, read.bytesRead);
          const end = part.indexOf(10);
          chunks.push(end < 0 ? part : part.subarray(0, end));
          n += read.bytesRead;
          if (end < 0) continue;
          const row = parseRoomMessage(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          if (
            row?.seq !== seq ||
            row.from !== "user" ||
            row.type !== "text" ||
            row.attachmentScope !== scope
          )
            return missing;
          const file = row.attachments?.find(
            (f) => f?.attachmentId === attachmentId && f.offset === offset,
          );
          const prefix = ".code-shell/attachments/" + roomId + "/";
          if (!file?.sha256 || !file.path.startsWith(prefix) || !file.mime || !file.name)
            return missing;
          const result = await load(
            workspace,
            roomId,
            {
              name: file.name,
              leaf: file.path.slice(prefix.length),
              attachmentId,
              mime: file.mime,
              sha256: file.sha256,
              size: file.size,
            },
            signal,
          );
          const current = this.getRoom(roomId);
          const after = lstatSync(this.msgPath(roomId));
          if (
            !current ||
            scope !== roomAttachmentScope(current) ||
            after.ino !== before.ino ||
            after.dev !== before.dev ||
            after.size < before.size
          )
            return { status: "denied" };
          return result;
        }
        return missing;
      } finally {
        await handle.close();
      }
    } catch {
      signal.throwIfAborted();
      return missing;
    }
  }

  /** Recover Host-only rows absent from the authorized CLI transcript. */
  getTranscriptActivity(
    id: string,
    thread: string,
    throughSeq: number,
  ): NonNullable<CcTranscriptSnapshot["roomActivity"]> {
    const room = this.getRoom(id);
    if (!room || room.claudeSessionId !== thread) throw new Error("room transcript identity changed");
    const activity: NonNullable<CcTranscriptSnapshot["roomActivity"]> = [];
    let input: RoomMessage | undefined;
    let emittedInput = 0;
    if (throughSeq === 0) return activity;
    const scope = `.code-shell/attachments/${id}/`;
    const through = scanRoomHistory(this.msgPath(id), parseRoomMessage, (row) => {
      if (row.seq > throughSeq || row.transcriptSource) return;
      // Native transcripts do not carry our attachment IDs. Keep a separate,
      // sequence-labelled user row, never infer a join by timestamp or text.
      if (
        row.from === "user" &&
        row.type === "text" &&
        row.attachments?.length &&
        row.attachmentScope === roomAttachmentScope(room)
      ) {
        const attachments = row.attachments.flatMap((file) =>
          file?.attachmentId && file.offset !== undefined
            ? [
                {
                  name: file.name,
                  mime: file.mime,
                  size: file.size,
                  path: file.path,
                  attachmentId: file.attachmentId,
                  offset: file.offset,
                  preview: file.preview,
                  width: file.width,
                  height: file.height,
                },
              ]
            : [],
        );
        if (attachments.length) {
          activity.push({
            seq: row.seq,
            ts: row.ts,
            from: "user",
            type: "text",
            text: "附件 · #" + row.seq + (row.text ? " · " + row.text.slice(0, 80) : ""),
            attachments,
          });
          emittedInput = row.seq;
        }
      }
      if (room.kind === "claude-code") {
        // The native log already owns the conversation. Never reclassify old errors.
        if (row.from === "system" && (row.type === "status" || row.type === "error")) {
          const { seq, ts, type, text } = row;
          activity.push({ seq, ts, from: "system", type, text });
        }
        return;
      }
      if (row.from === "user" && row.type === "text") input = row;
      if (row.from !== "system" || row.type !== "error" || row.reason !== "thread_occupied") return;
      // The existing Host diagnostic records a typed writer refusal and its exact
      // original turn sequence. Use that provenance, independent of prompt text.
      const link =
        /^Codex thread-store conflict: thread ([a-zA-Z0-9_-]{1,128}) already has an active writer \(exit \d+\)(?:\n输入 #(\d+)(?: · [a-zA-Z0-9_-]{1,128})?)?$/.exec(
          row.summary ?? "",
        );
      if (!link || link[1] !== thread) return;
      if (input && input.seq === Number(link[2]) && input.seq !== emittedInput) {
        emittedInput = input.seq;
        const attachments = input.attachments?.flatMap((item) =>
          item &&
          typeof item.path === "string" &&
          item.path.startsWith(scope) &&
          !item.path.includes("\\") &&
          !item.path.split("/").some((part) => !part || part === "." || part === "..") &&
          typeof item.name === "string" &&
          !item.name.includes("/") &&
          !item.name.includes("\\") &&
          Number.isSafeInteger(item.size) &&
          item.size >= 0
            ? [
                {
                  path: item.path,
                  name: item.name,
                  size: item.size,
                  ...(typeof item.mime === "string" ? { mime: item.mime } : {}),
                },
              ]
            : [],
        );
        activity.push({
          seq: input.seq,
          ts: input.ts,
          from: "user",
          type: "text",
          text: input.text,
          ...(attachments?.length ? { attachments } : {}),
        });
      }
      activity.push({
        seq: row.seq,
        ts: row.ts,
        from: "system",
        type: "error",
        text: row.text,
        summary: row.summary,
        reason: "thread_occupied",
      });
    });
    const current = this.getRoom(id);
    if (through < throughSeq || current?.kind !== room.kind || current.claudeSessionId !== thread)
      throw new Error("room transcript identity changed");
    return activity;
  }

  getHistoryPage(id: string, request: RoomHistoryRequest = {}): RoomHistoryPage<RoomMessage> {
    if (!this.getRoom(id)) throw new Error("room is missing or its metadata is corrupt");
    return readRoomHistoryPage(this.roomDir(id), id, request, parseRoomMessage);
  }
}

/* ---- Room item detail references (stored on room history lines) ---- */

export const ROOM_ITEM_DETAIL_MAX_FILES = 200;
export const ROOM_ITEM_DETAIL_MAX_PART_BYTES = 4 * 1024 * 1024;
export const ROOM_ITEM_DETAIL_MAX_PATH = 4096;
export const ROOM_ITEM_DETAIL_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type RoomFileChangeKind = "add" | "delete" | "update";

/** Stored size of one body; `originalBytes > bytes` is an explicit, visible truncation. */
export interface RoomItemDetailPart {
  bytes: number;
  originalBytes: number;
}
export interface RoomItemDetailFile {
  path: string;
  kind: RoomFileChangeKind;
  movePath?: string;
  added: number;
  removed: number;
  diffFormat?: "content" | "unified";
  /** Absent: the source sent no diff for this file. */
  diff?: RoomItemDetailPart;
}
/**
 * - `full`: bodies are stored under `id`.
 * - `inline`: the summary already is the whole body.
 * - `withheld`: hidden or sensitive; the body was never kept.
 * - `summary_only`: the body could not be kept; only the summary exists.
 */
export interface RoomItemDetailRef {
  status: "full" | "inline" | "withheld" | "summary_only";
  id?: string;
  text?: RoomItemDetailPart;
  files?: RoomItemDetailFile[];
  /** Files beyond the listed maximum. */
  omittedFiles?: number;
}

export function roomItemDetailCount(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

function partRef(value: unknown): RoomItemDetailPart | undefined {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return undefined;
  const bytes = raw.bytes;
  const originalBytes = raw.originalBytes;
  if (
    !Number.isSafeInteger(bytes) ||
    !Number.isSafeInteger(originalBytes) ||
    (bytes as number) < 0 ||
    (bytes as number) > ROOM_ITEM_DETAIL_MAX_PART_BYTES ||
    (originalBytes as number) < (bytes as number)
  )
    return undefined;
  return { bytes: bytes as number, originalBytes: originalBytes as number };
}

/**
 * Validate a reference read back from history. A malformed reference is
 * dropped (the message stays readable as its summary); it never throws.
 */
export function sanitizeRoomItemDetailRef(value: unknown): RoomItemDetailRef | undefined {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const status = raw.status;
  if (status === "inline" || status === "withheld" || status === "summary_only") return { status };
  if (status !== "full" || typeof raw.id !== "string" || !ROOM_ITEM_DETAIL_ID.test(raw.id))
    return undefined;
  const ref: RoomItemDetailRef = { status, id: raw.id };
  if (raw.text !== undefined) {
    const text = partRef(raw.text);
    if (!text) return undefined;
    ref.text = text;
  }
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || raw.files.length > ROOM_ITEM_DETAIL_MAX_FILES)
      return undefined;
    const files: RoomItemDetailFile[] = [];
    for (const entry of raw.files) {
      const file = entry as Record<string, unknown> | null;
      if (
        !file ||
        typeof file.path !== "string" ||
        !file.path ||
        file.path.length > ROOM_ITEM_DETAIL_MAX_PATH ||
        file.path.includes("\0") ||
        (file.kind !== "add" && file.kind !== "delete" && file.kind !== "update")
      )
        return undefined;
      const diff = file.diff === undefined ? undefined : partRef(file.diff);
      if (file.diff !== undefined && !diff) return undefined;
      files.push({
        path: file.path,
        kind: file.kind,
        ...(typeof file.movePath === "string" &&
        file.movePath &&
        file.movePath.length <= ROOM_ITEM_DETAIL_MAX_PATH
          ? { movePath: file.movePath }
          : {}),
        added: roomItemDetailCount(file.added),
        removed: roomItemDetailCount(file.removed),
        ...(file.diffFormat === "content" || file.diffFormat === "unified"
          ? { diffFormat: file.diffFormat }
          : {}),
        ...(diff ? { diff } : {}),
      });
    }
    ref.files = files;
  }
  if (roomItemDetailCount(raw.omittedFiles))
    ref.omittedFiles = roomItemDetailCount(raw.omittedFiles);
  return ref;
}
