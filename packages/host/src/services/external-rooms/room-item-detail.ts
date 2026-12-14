import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ROOM_ITEM_DETAIL_ID as UUID,
  ROOM_ITEM_DETAIL_MAX_FILES,
  ROOM_ITEM_DETAIL_MAX_PART_BYTES as MAX_PART_BYTES,
  ROOM_ITEM_DETAIL_MAX_PATH as MAX_PATH,
  roomItemDetailCount as count,
  sanitizeRoomItemDetailRef,
  type RoomFileChangeKind,
  type RoomItemDetailFile,
  type RoomItemDetailPart,
  type RoomItemDetailRef,
} from "./room-history-reader.js";

// The reference shape and its validation live with the history reader, so a
// storage-only history consumer validates references without this module's I/O.
export {
  ROOM_ITEM_DETAIL_MAX_FILES,
  sanitizeRoomItemDetailRef,
  type RoomFileChangeKind,
  type RoomItemDetailFile,
  type RoomItemDetailPart,
  type RoomItemDetailRef,
} from "./room-history-reader.js";

/**
 * Full public tool results for room items, kept beside the room history.
 *
 * A room message line only carries a reference (`RoomItemDetailRef`): the
 * status, byte sizes, file paths and line counts. The bodies live in one
 * private directory per item and are read back in bounded UTF-8 chunks on
 * request, re-scoped to the room and tool call each time. Nothing here is put
 * into a live broadcast or the room list.
 */

/** Bytes returned per read. Chunks end on a line break when one is near, else on a code point. */
export const ROOM_ITEM_DETAIL_CHUNK_BYTES = 32 * 1024;
const MAX_DETAIL_BYTES = 16 * 1024 * 1024;
const MAX_META_BYTES = 256 * 1024;
const DETAIL_DIR = "item-details";
const encoder = new TextEncoder();

/** What a room agent hands over before it shortens a result into its summary. */
export interface RoomToolDetailInput {
  /** The public result body (display/transcript text, else the raw result). */
  text?: string;
  files?: Array<{
    path: string;
    kind: RoomFileChangeKind;
    movePath?: string;
    diff?: string;
    diffFormat?: "content" | "unified";
    added: number;
    removed: number;
  }>;
  /** Hidden or sensitive: only the summary placeholder may be kept. */
  withheld?: true;
}

export interface RoomItemDetailRequest {
  detailId: string;
  toolId: string;
  /** `text`, or the index of a file's diff. */
  part: "text" | number;
  /** UTF-8 byte offset previously returned as `nextOffset` (0 to start). */
  offset?: number;
}
export interface RoomItemDetailChunk {
  detailId: string;
  part: "text" | number;
  offset: number;
  /** Absent on the last chunk. */
  nextOffset?: number;
  bytes: number;
  originalBytes: number;
  text: string;
}

export class RoomItemDetailError extends Error {
  constructor(
    readonly code: "missing" | "invalid" | "changed",
    message: string,
  ) {
    super(message);
    this.name = "RoomItemDetailError";
  }
}

/** Filesystem effects, injectable so the store is testable in memory. */
export interface RoomItemDetailIo {
  /** Create `<dir>/<id>/` with exactly `files`, atomically. */
  writeDetail(dir: string, id: string, files: Record<string, Uint8Array>): void;
  readFile(path: string, maxBytes: number): Promise<Uint8Array>;
  readSlice(
    path: string,
    offset: number,
    length: number,
  ): Promise<{ bytes: Uint8Array; size: number }>;
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/** Largest prefix of `bytes` within `max` that ends on a code point boundary. */
export function utf8Prefix(bytes: Uint8Array, max: number): Uint8Array {
  if (bytes.length <= max) return bytes;
  let end = max;
  while (end > 0 && isContinuation(bytes[end])) end--;
  return bytes.subarray(0, end);
}

/**
 * Length of the chunk starting at `slice[0]`. `slice` holds at least one byte
 * past the chunk when the part continues, so the boundary can be inspected.
 */
export function chunkLength(slice: Uint8Array, remaining: number, max: number): number {
  let length = Math.min(max, remaining);
  if (length === remaining) return length;
  const newline = slice.lastIndexOf(0x0a, length - 1);
  if (newline >= length / 2) return newline + 1;
  while (length > 0 && isContinuation(slice[length])) length--;
  // Keep a CRLF pair together.
  if (length > 1 && slice[length - 1] === 0x0d && slice[length] === 0x0a) length--;
  return length;
}

function part(bytes: Uint8Array, budget: number): { stored: Uint8Array; ref: RoomItemDetailPart } {
  const stored = utf8Prefix(bytes, Math.max(0, Math.min(MAX_PART_BYTES, budget)));
  return { stored, ref: { bytes: stored.length, originalBytes: bytes.length } };
}

export const nodeRoomItemDetailIo: RoomItemDetailIo = {
  writeDetail(dir, id, files) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const staging = join(dir, ".tmp-" + id);
    try {
      mkdirSync(staging, { mode: 0o700 });
      for (const [name, bytes] of Object.entries(files))
        writeFileSync(join(staging, name), bytes, { mode: 0o600, flag: "wx" });
      renameSync(staging, join(dir, id));
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  },
  async readFile(path, maxBytes) {
    const { bytes, size } = await nodeRoomItemDetailIo.readSlice(path, 0, maxBytes + 1);
    if (size > maxBytes) throw new RoomItemDetailError("invalid", "条目详情记录异常。");
    return bytes;
  },
  async readSlice(path, offset, length) {
    for (const directory of [join(path, ".."), join(path, "..", "..")]) {
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new RoomItemDetailError("missing", "条目详情不存在。");
    }
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new RoomItemDetailError("invalid", "条目详情记录异常。");
      const want = Math.max(0, Math.min(length, stat.size - offset));
      const bytes = new Uint8Array(want);
      let read = 0;
      while (read < want) {
        const n = readSync(fd, bytes, read, want - read, offset + read);
        if (n <= 0) break;
        read += n;
      }
      return { bytes: bytes.subarray(0, read), size: stat.size };
    } finally {
      closeSync(fd);
    }
  },
};

interface StoredMeta {
  version: 1;
  roomId: string;
  toolId: string;
  ref: RoomItemDetailRef;
}

export class RoomItemDetails {
  constructor(
    private readonly roomDir: (roomId: string) => string,
    private readonly io: RoomItemDetailIo = nodeRoomItemDetailIo,
    private readonly newId: () => string = randomUUID,
  ) {}

  /**
   * Keep the bodies of one tool result before its summary is written. A
   * failure to store degrades to `summary_only`; it never blocks the message.
   */
  record(
    roomId: string,
    toolId: string | undefined,
    input: RoomToolDetailInput,
    summary: string,
  ): RoomItemDetailRef {
    if (input.withheld) return { status: "withheld" };
    const text = input.text ?? "";
    const changes = input.files ?? [];
    if (!changes.length && text === summary) return { status: "inline" };
    if (!toolId) return { status: "summary_only" };
    const id = this.newId();
    let budget = MAX_DETAIL_BYTES;
    const files: Record<string, Uint8Array> = {};
    const ref: RoomItemDetailRef = { status: "full", id };
    if (text) {
      const stored = part(encoder.encode(text), budget);
      budget -= stored.ref.bytes;
      files.text = stored.stored;
      ref.text = stored.ref;
    }
    if (changes.length) {
      ref.files = changes.slice(0, ROOM_ITEM_DETAIL_MAX_FILES).map((change, index) => {
        const file: RoomItemDetailFile = {
          path: change.path.slice(0, MAX_PATH),
          kind: change.kind,
          ...(change.movePath ? { movePath: change.movePath.slice(0, MAX_PATH) } : {}),
          added: count(change.added),
          removed: count(change.removed),
          ...(change.diffFormat ? { diffFormat: change.diffFormat } : {}),
        };
        if (change.diff !== undefined) {
          const stored = part(encoder.encode(change.diff), budget);
          budget -= stored.ref.bytes;
          files["diff-" + index] = stored.stored;
          file.diff = stored.ref;
        }
        return file;
      });
      if (changes.length > ROOM_ITEM_DETAIL_MAX_FILES)
        ref.omittedFiles = changes.length - ROOM_ITEM_DETAIL_MAX_FILES;
    }
    const meta: StoredMeta = { version: 1, roomId, toolId, ref };
    files["meta.json"] = encoder.encode(JSON.stringify(meta));
    try {
      this.io.writeDetail(join(this.roomDir(roomId), DETAIL_DIR), id, files);
    } catch {
      return { status: "summary_only" };
    }
    return ref;
  }

  /** Read one bounded chunk, re-checking that the item belongs to this room and tool call. */
  async read(roomId: string, request: RoomItemDetailRequest): Promise<RoomItemDetailChunk> {
    const offset = request.offset ?? 0;
    if (
      !UUID.test(request.detailId) ||
      typeof request.toolId !== "string" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (request.part !== "text" &&
        (!Number.isSafeInteger(request.part) ||
          request.part < 0 ||
          request.part >= ROOM_ITEM_DETAIL_MAX_FILES))
    )
      throw new RoomItemDetailError("invalid", "条目详情请求无效。");
    const base = join(this.roomDir(roomId), DETAIL_DIR, request.detailId);
    let meta: StoredMeta;
    try {
      meta = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await this.io.readFile(join(base, "meta.json"), MAX_META_BYTES),
        ),
      ) as StoredMeta;
    } catch {
      throw new RoomItemDetailError("missing", "条目详情不存在或已清理。");
    }
    const ref = sanitizeRoomItemDetailRef(meta?.ref);
    // A reference from another room, or from another call with the same id, is
    // indistinguishable from a missing one to the reader.
    if (
      meta?.version !== 1 ||
      meta.roomId !== roomId ||
      meta.toolId !== request.toolId ||
      ref?.status !== "full" ||
      ref.id !== request.detailId
    )
      throw new RoomItemDetailError("missing", "条目详情不存在或已清理。");
    const stored = request.part === "text" ? ref.text : ref.files?.[request.part]?.diff;
    if (!stored) throw new RoomItemDetailError("missing", "这一项没有可读取的正文。");
    if (offset > stored.bytes) throw new RoomItemDetailError("invalid", "条目详情位置无效。");
    const name = request.part === "text" ? "text" : "diff-" + request.part;
    const { bytes, size } = await this.io
      .readSlice(join(base, name), offset, ROOM_ITEM_DETAIL_CHUNK_BYTES + 4)
      .catch((error: unknown) => {
        if (error instanceof RoomItemDetailError) throw error;
        throw new RoomItemDetailError("missing", "条目详情不存在或已清理。");
      });
    if (size !== stored.bytes) throw new RoomItemDetailError("changed", "条目详情已变化。");
    if (offset < size && isContinuation(bytes[0]))
      throw new RoomItemDetailError("invalid", "条目详情位置无效。");
    const length = chunkLength(bytes, size - offset, ROOM_ITEM_DETAIL_CHUNK_BYTES);
    if (length === 0 && offset < size) throw new RoomItemDetailError("changed", "条目详情已变化。");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } catch {
      throw new RoomItemDetailError("changed", "条目详情已变化。");
    }
    const next = offset + length;
    return {
      detailId: request.detailId,
      part: request.part,
      offset,
      ...(next < size ? { nextOffset: next } : {}),
      bytes: stored.bytes,
      originalBytes: stored.originalBytes,
      text,
    };
  }
}
