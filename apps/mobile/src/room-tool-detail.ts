import type {
  RoomItemDetail,
  RoomItemDetailPage,
} from "../../../packages/web/src/lib/roomItemDetail";

/**
 * One expandable body of a room tool card (its result text, or one file's
 * diff), loaded page by page from the Host. Pages are appended only at the
 * exact cursor the previous page returned, so a repeated, late or reordered
 * reply can never duplicate or skip content.
 */
export interface RoomDetailPart {
  text: string;
  /** Cursor of the next page; undefined before the first page and after the last. */
  nextOffset?: number;
  started: boolean;
  loading: boolean;
  error?: string;
  bytes?: number;
  originalBytes?: number;
}

export const emptyRoomDetailPart: RoomDetailPart = { text: "", started: false, loading: false };

export type RoomDetailPartAction =
  | { type: "request"; offset: number }
  | { type: "page"; page: RoomItemDetailPage }
  | { type: "fail"; offset: number; message: string };

/** The cursor the next request must use, or undefined when nothing remains. */
export function roomDetailCursor(state: RoomDetailPart): number | undefined {
  if (!state.started) return 0;
  return state.nextOffset;
}

export function reduceRoomDetailPart(
  state: RoomDetailPart,
  action: RoomDetailPartAction,
): RoomDetailPart {
  const cursor = roomDetailCursor(state);
  switch (action.type) {
    case "request":
      // One page in flight at a time, and only at the current cursor.
      if (state.loading || cursor === undefined || action.offset !== cursor) return state;
      return { ...state, loading: true, error: undefined };
    case "page": {
      if (!state.loading || action.page.offset !== cursor) return state;
      return {
        text: state.text + action.page.text,
        nextOffset: action.page.nextOffset,
        started: true,
        loading: false,
        bytes: action.page.bytes,
        originalBytes: action.page.originalBytes,
      };
    }
    case "fail":
      if (!state.loading || action.offset !== cursor) return state;
      return { ...state, loading: false, error: action.message };
  }
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Why the full body cannot be shown, or that it was kept truncated. */
export function roomDetailNotice(
  detail: RoomItemDetail | undefined,
  summary: string | undefined,
): string | undefined {
  if (!detail)
    // A room record without a detail reference was cut at exactly 400 characters.
    return summary?.length === 400 ? "此记录可能只保存了前 400 字的摘要。" : undefined;
  switch (detail.status) {
    case "withheld":
      return "此结果含隐藏或敏感内容，未保存正文。";
    case "summary_only":
      return "仅摘要：完整内容未能保存。";
    case "inline":
      return undefined;
    case "full":
      return detail.text && detail.text.originalBytes > detail.text.bytes
        ? truncatedNotice(detail.text)
        : undefined;
  }
}

export function truncatedNotice(part: { bytes: number; originalBytes: number }): string {
  return `内容过长，只保存了前 ${size(part.bytes)}（原始 ${size(part.originalBytes)}）。`;
}

export function remainingLabel(state: RoomDetailPart): string {
  const total = state.bytes ?? 0;
  const loaded = state.nextOffset ?? total;
  return `加载更多（剩余 ${size(Math.max(0, total - loaded))}）`;
}

const KIND_LABEL = { add: "新增", delete: "删除", update: "修改" } as const;

export function roomFileTitle(file: NonNullable<RoomItemDetail["files"]>[number]): string {
  return `${KIND_LABEL[file.kind]} ${file.movePath ? `${file.path} → ${file.movePath}` : file.path}`;
}
