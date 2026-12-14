import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import type { ChatItem } from "./streamReducer.js";

/**
 * Room tool results: the reference carried by a room message (sizes, file
 * paths, line counts — never the body) and the bounded on-demand reads of the
 * body over the paired socket.
 */
export type RoomItemDetail = NonNullable<Extract<ChatItem, { kind: "tool" }>["roomDetail"]>;
type RoomDetailFile = NonNullable<RoomItemDetail["files"]>[number];
type RoomDetailPart = NonNullable<RoomItemDetail["text"]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_FILES = 200;
const MAX_PART_BYTES = 4 * 1024 * 1024;
const MAX_PATH = 4096;
const READ_TIMEOUT_MS = 20_000;

function count(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

function part(value: unknown): RoomDetailPart | undefined {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return undefined;
  const { bytes, originalBytes } = raw;
  if (
    !Number.isSafeInteger(bytes) ||
    !Number.isSafeInteger(originalBytes) ||
    (bytes as number) < 0 ||
    (bytes as number) > MAX_PART_BYTES ||
    (originalBytes as number) < (bytes as number)
  )
    return undefined;
  return { bytes: bytes as number, originalBytes: originalBytes as number };
}

/** Validate a reference from the (untrusted) Host; anything malformed is dropped. */
export function readRoomItemDetail(value: unknown): RoomItemDetail | undefined {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (raw.status === "inline" || raw.status === "withheld" || raw.status === "summary_only")
    return { status: raw.status };
  if (raw.status !== "full" || typeof raw.id !== "string" || !UUID.test(raw.id)) return undefined;
  const detail: RoomItemDetail = { status: "full", id: raw.id };
  if (raw.text !== undefined) {
    const text = part(raw.text);
    if (!text) return undefined;
    detail.text = text;
  }
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || raw.files.length > MAX_FILES) return undefined;
    const files: RoomDetailFile[] = [];
    for (const entry of raw.files) {
      const file = entry as Record<string, unknown> | null;
      if (
        !file ||
        typeof file.path !== "string" ||
        !file.path ||
        file.path.length > MAX_PATH ||
        (file.kind !== "add" && file.kind !== "delete" && file.kind !== "update")
      )
        return undefined;
      const diff = file.diff === undefined ? undefined : part(file.diff);
      if (file.diff !== undefined && !diff) return undefined;
      files.push({
        path: file.path,
        kind: file.kind,
        ...(typeof file.movePath === "string" && file.movePath && file.movePath.length <= MAX_PATH
          ? { movePath: file.movePath }
          : {}),
        added: count(file.added),
        removed: count(file.removed),
        ...(file.diffFormat === "content" || file.diffFormat === "unified"
          ? { diffFormat: file.diffFormat }
          : {}),
        ...(diff ? { diff } : {}),
      });
    }
    detail.files = files;
  }
  if (count(raw.omittedFiles)) detail.omittedFiles = count(raw.omittedFiles);
  return detail;
}

export interface RoomItemDetailPage {
  offset: number;
  nextOffset?: number;
  bytes: number;
  originalBytes: number;
  text: string;
}

export class RoomItemDetailReadError extends Error {
  constructor(
    readonly reason: "offline" | "stale" | "failed" | "timeout",
    message: string,
  ) {
    super(message);
    this.name = "RoomItemDetailReadError";
  }
}

interface Pending {
  roomId: string;
  detailId: string;
  part: "text" | number;
  offset: number;
  resolve(page: RoomItemDetailPage): void;
  reject(error: RoomItemDetailReadError): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Correlated `room.itemDetail` reads. A reply is accepted only for the exact
 * request (room, item, part, offset) that is still pending on the current
 * connection while that room is still the open one; everything else is
 * dropped, so a late page never lands in another room, device or project.
 */
export class RoomItemDetailReads {
  private readonly pending = new Map<string, Pending>();
  private generation?: number;
  private sequence = 0;

  constructor(
    private readonly send: (event: MobileClientEvent) => boolean,
    private readonly activeRoom: () => string | null | undefined,
    private readonly timeoutMs = READ_TIMEOUT_MS,
  ) {}

  read(
    roomId: string,
    request: { detailId: string; toolId: string; part: "text" | number; offset: number },
  ): Promise<RoomItemDetailPage> {
    if (roomId !== this.activeRoom())
      return Promise.reject(new RoomItemDetailReadError("stale", "已切换到其它会话。"));
    const requestId = `room-detail:${this.generation ?? 0}:${++this.sequence}`;
    return new Promise<RoomItemDetailPage>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId))
          reject(new RoomItemDetailReadError("timeout", "读取超时，请重试。"));
      }, this.timeoutMs);
      this.pending.set(requestId, {
        roomId,
        detailId: request.detailId,
        part: request.part,
        offset: request.offset,
        resolve,
        reject,
        timer,
      });
      if (!this.send({ type: "room.itemDetail", roomId, ...request, requestId })) {
        this.settle(requestId)?.reject(new RoomItemDetailReadError("offline", "当前未连接电脑。"));
      }
    });
  }

  /** Returns true when the event was a detail reply (consumed). */
  accept(event: MobileServerEvent, generation?: number): boolean {
    if (generation !== undefined && generation !== this.generation) {
      if (this.generation !== undefined) this.reset("连接已重建，请重新展开。");
      this.generation = generation;
    }
    if (event.type === "room.itemDetail.ok") {
      const request = this.settle(event.requestId);
      if (!request) return true;
      if (
        event.roomId !== request.roomId ||
        event.detailId !== request.detailId ||
        event.part !== request.part ||
        event.offset !== request.offset ||
        request.roomId !== this.activeRoom() ||
        typeof event.text !== "string"
      ) {
        request.reject(new RoomItemDetailReadError("stale", "已切换到其它会话。"));
        return true;
      }
      request.resolve({
        offset: event.offset,
        ...(typeof event.nextOffset === "number" && event.nextOffset > event.offset
          ? { nextOffset: event.nextOffset }
          : {}),
        bytes: event.bytes,
        originalBytes: event.originalBytes,
        text: event.text,
      });
      return true;
    }
    if (event.type === "room.error" && event.requestId && this.pending.has(event.requestId)) {
      this.settle(event.requestId)!.reject(new RoomItemDetailReadError("failed", event.message));
      return true;
    }
    return false;
  }

  /** Fail every pending read (disconnect, device or project change). */
  reset(message = "连接已断开。"): void {
    for (const id of [...this.pending.keys()])
      this.settle(id)?.reject(new RoomItemDetailReadError("stale", message));
  }

  private settle(requestId: string): Pending | undefined {
    const request = this.pending.get(requestId);
    if (!request) return undefined;
    this.pending.delete(requestId);
    clearTimeout(request.timer);
    return request;
  }
}

export type RoomDiffLine = { kind: "add" | "del" | "hunk" | "meta" | "ctx"; text: string };

/**
 * Classify a loaded diff body for display. `content` bodies (a whole added or
 * deleted file) are entirely additions or deletions. Line endings are kept out
 * of the text; a trailing break does not produce an empty extra line.
 */
export function roomDiffLines(
  text: string,
  file: { kind: "add" | "delete" | "update"; diffFormat?: "content" | "unified" },
): RoomDiffLine[] {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.at(-1) === "") lines.pop();
  if (file.diffFormat !== "unified")
    return lines.map((line) => ({ kind: file.kind === "delete" ? "del" : "add", text: line }));
  let header = true;
  return lines.map((line) => {
    if (line.startsWith("@@")) {
      header = false;
      return { kind: "hunk", text: line };
    }
    if (header && (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ")))
      return { kind: "meta", text: line };
    if (line.startsWith("+")) return { kind: "add", text: line };
    if (line.startsWith("-")) return { kind: "del", text: line };
    return { kind: "ctx", text: line };
  });
}
