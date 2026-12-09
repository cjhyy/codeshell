/** Shared browser-only user input projection for live and durable replay. */
import type { UserAttachmentSummary } from "./streamReducer.js";

type ObjectValue = Record<string, unknown>;

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function contentBlocks(value: unknown): ObjectValue[] {
  return Array.isArray(value)
    ? value.map(object).filter((block): block is ObjectValue => block !== undefined)
    : [];
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  return contentBlocks(value)
    .filter((block) => block.type === "text")
    .map((block) => text(block.text))
    .join("");
}

function unescapeAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function attachmentName(path: string): string {
  const name = path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "附件";
  // The canonical staging service prefixes a content hash; it is not part of
  // the filename the user selected. Other paths keep their original basename.
  return path.includes(".code-shell/attachments/") ? name.replace(/^[a-f0-9]{16}-/, "") : name;
}

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
};

/** An `<attached-image-paths>` entry is an image; its extension names the type. */
function imageMimeFromPath(path: string): string | undefined {
  return IMAGE_MIME_BY_EXTENSION[path.split(".").pop()?.toLowerCase() ?? ""];
}

function byteSize(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

/** Hide engine attachment plumbing while retaining attachment-only messages. */
export function transcriptUserDisplay(
  data: ObjectValue,
  options: { includeAbsolutePaths?: boolean; cwd?: string } = {},
): {
  text: string;
  attachments: UserAttachmentSummary[];
} {
  const attachments: UserAttachmentSummary[] = [];
  const absolutePath = (path: string): string =>
    /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(path) || !options.cwd
      ? path
      : `${options.cwd.replace(/[\\/]$/, "")}/${path}`;
  const imagePaths: string[] = [];
  let raw = textContent(data.content);
  raw = replaceTagBlocks(
    raw,
    "attached-file",
    (head) => pathAttribute(head, false),
    (match, path, metadata) => {
      if (!/^absolutePath:\s*.+$/m.test(metadata) || !/^origin:\s*.+$/m.test(metadata)) {
        return match;
      }
      const mime = metadata.match(/^mime:\s*(.+)$/m)?.[1]?.trim();
      attachments.push({
        name: attachmentName(unescapeAttribute(path)),
        path: unescapeAttribute(path),
        ...(options.includeAbsolutePaths
          ? { absPath: metadata.match(/^absolutePath:\s*(.+)$/m)![1]!.trim() }
          : {}),
        size: byteSize(metadata.match(/^size:\s*(\d+)\s*$/m)?.[1]),
        ...(mime ? { mime } : {}),
      });
      return "";
    },
  );
  raw = replaceTagBlocks(
    raw,
    "attached-directory",
    (head) => pathAttribute(head, true),
    (_match, path) => {
      attachments.push({
        name: `${attachmentName(unescapeAttribute(path))}/`,
        path: unescapeAttribute(path),
        ...(options.includeAbsolutePaths ? { absPath: absolutePath(unescapeAttribute(path)) } : {}),
        size: 0,
      });
      return "";
    },
  );
  raw = replaceTagBlocks(
    raw,
    "attached-image-paths",
    (head) => (head === "" ? "" : undefined),
    (_match, _attribute, paths) => {
      imagePaths.push(
        ...paths
          .split("\n")
          .map((path) => path.trim())
          .filter(Boolean),
      );
      return "";
    },
    imagePathNoteEnd,
  );
  const imageBlocks = contentBlocks(data.content).filter((block) => block.type === "image");
  for (let index = 0; index < Math.max(imageBlocks.length, imagePaths.length); index++) {
    const source = object(imageBlocks[index]?.source);
    const encoded = text(source?.data).replace(/\s/g, "");
    const mime =
      typeof source?.media_type === "string"
        ? source.media_type
        : imagePaths[index] && imageMimeFromPath(imagePaths[index]);
    attachments.push({
      name: imagePaths[index] ? attachmentName(imagePaths[index]) : `图片 ${index + 1}`,
      ...(imagePaths[index] ? { path: imagePaths[index] } : {}),
      ...(options.includeAbsolutePaths && imagePaths[index]
        ? { absPath: absolutePath(imagePaths[index]) }
        : {}),
      size: encoded
        ? Math.max(0, Math.floor((encoded.length * 3) / 4) - trailingPadding(encoded))
        : byteSize(source?.byteLength),
      ...(mime ? { mime } : {}),
    });
  }
  const explicit = Array.isArray(data.attachments)
    ? data.attachments.flatMap((item) => {
        const attachment = object(item);
        const name = text(attachment?.name) || text(attachment?.originalName);
        return name
          ? [
              {
                name,
                size: byteSize(attachment?.size),
                ...(typeof attachment?.mime === "string" ? { mime: attachment.mime } : {}),
                ...(typeof attachment?.path === "string" ? { path: attachment.path } : {}),
              },
            ]
          : [];
      })
    : [];
  return {
    text: typeof data.displayText === "string" ? data.displayText : raw.trim(),
    attachments: explicit.length ? explicit : attachments,
  };
}

/** Apply the canonical display projection without copying image payloads. */
export function projectOutputUserEvent<T extends { type?: unknown; transcriptMessage?: unknown }>(
  event: T,
): T {
  if (event.type !== "session_user_message" && event.type !== "steer_injected") return event;
  const message = object(event.transcriptMessage);
  return message
    ? {
        ...event,
        ...transcriptUserDisplay(message, {
          includeAbsolutePaths: true,
          ...(typeof message.cwd === "string" ? { cwd: message.cwd } : {}),
        }),
      }
    : event;
}

/** Count the base64 padding characters at the end of `encoded`. */
function trailingPadding(encoded: string): number {
  let count = 0;
  while (count < encoded.length && encoded[encoded.length - 1 - count] === "=") count += 1;
  return count;
}

/**
 * Replace each `<tag…>inner</tag>` block with the callback's result, closing at
 * the first `</tag>` after the opening tag as a lazy pattern would, in one
 * linear scan. `readHead` returns the path attribute of an accepted opening tag
 * (the text between the tag name and `>`), or undefined to skip it. `suffixEnd`
 * may extend the replaced range past the closing tag.
 */
function replaceTagBlocks(
  raw: string,
  tag: string,
  readHead: (head: string) => string | undefined,
  replace: (match: string, attribute: string, inner: string) => string,
  suffixEnd?: (raw: string, at: number) => number,
): string {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let out = "";
  let from = 0;
  let search = 0;
  for (;;) {
    const start = raw.indexOf(open, search);
    if (start < 0) break;
    const headEnd = raw.indexOf(">", start + open.length);
    if (headEnd < 0) break;
    const attribute = readHead(raw.slice(start + open.length, headEnd));
    if (attribute === undefined) {
      search = start + 1;
      continue;
    }
    const end = raw.indexOf(close, headEnd + 1);
    if (end < 0) break;
    let after = end + close.length;
    if (suffixEnd) after = suffixEnd(raw, after);
    out +=
      raw.slice(from, start) +
      replace(raw.slice(start, after), attribute, raw.slice(headEnd + 1, end));
    from = after;
    search = after;
  }
  return out + raw.slice(from);
}

/** ` path="…"` exactly, or with further attributes when `extra` is set. */
function pathAttribute(head: string, extra: boolean): string | undefined {
  let index = 0;
  while (index < head.length && /\s/.test(head[index]!)) index += 1;
  if (index === 0 || !head.startsWith('path="', index)) return undefined;
  const valueStart = index + 'path="'.length;
  const valueEnd = head.indexOf('"', valueStart);
  if (valueEnd < 0) return undefined;
  if (!extra && valueEnd !== head.length - 1) return undefined;
  return head.slice(valueStart, valueEnd);
}

const IMAGE_PATH_NOTE = "(上面附带的图片在工作区的真实路径";

/** Whitespace, then the optional one-line image path note, after the block. */
function imagePathNoteEnd(raw: string, at: number): number {
  let index = at;
  while (index < raw.length && /\s/.test(raw[index]!)) index += 1;
  if (!raw.startsWith(IMAGE_PATH_NOTE, index)) return index;
  const lineEnd = raw.indexOf("\n", index);
  const line = raw.slice(index, lineEnd < 0 ? raw.length : lineEnd);
  const closing = line.lastIndexOf(")");
  return closing >= IMAGE_PATH_NOTE.length ? index + closing + 1 : index;
}
