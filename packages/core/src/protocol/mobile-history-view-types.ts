/** Attachment summary shown on a phone conversation row (also stored on CLI room messages). */
export interface MobileHistoryAttachment {
  name: string;
  mime?: string;
  size: number;
  path?: string;
  absPath?: string;
  attachmentId?: string;
  offset?: number;
  roomSeq?: number;
  width?: number;
  height?: number;
  preview?: "thumbnail" | "original" | "file" | "unavailable";
}
/** Expanded body of a phone conversation row (the phone item detail sheet). */
export interface MobileHistoryDetail {
  text?: string;
  args?: Record<string, unknown>;
  result?: string;
  reasoning?: string;
}
