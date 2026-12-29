import { MOBILE_MAX_ATTACHMENT_TOTAL_BYTES } from "@codeshell/web/lib/mobileAttachments";
import { phoneText } from "./phone-messages";

export type ProjectEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size: number;
  modifiedAt?: number;
};
type DirectoryPage = { path: string; files: ProjectEntry[]; truncated: boolean };

// Downloads use the same buffered transport as original attachments.
export const downloadLimit = MOBILE_MAX_ATTACHMENT_TOTAL_BYTES;

function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !!value &&
    value !== "." &&
    value !== ".." &&
    !/[\\/\u0000-\u001f\u007f]/u.test(value)
  );
}

export function checkDirectory(value: unknown, folder: string): DirectoryPage {
  const page = value as DirectoryPage;
  if (
    (folder && !folder.split("/").every(validName)) ||
    page?.path !== folder ||
    !Array.isArray(page.files)
  )
    throw new Error(phoneText("fileListFailed"));
  // A Unix file name may contain characters the phone cannot safely save.
  // Keep its siblings accessible and disclose that the listing is partial.
  const files = page.files.filter(
    (entry) =>
      validName(entry?.name) &&
      entry.path === (folder ? folder + "/" : "") + entry.name &&
      (entry.kind === "directory" || entry.kind === "file") &&
      Number.isSafeInteger(entry.size) &&
      entry.size >= 0,
  );
  return { path: folder, files, truncated: !!page.truncated || files.length !== page.files.length };
}

export type FileOrder = "byName" | "byModified" | "bySize";
export function listedFiles(files: readonly ProjectEntry[], query: string, order: FileOrder) {
  const needle = query.trim().toLowerCase();
  return files
    .filter((entry) => entry.name.toLowerCase().includes(needle))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      const delta =
        order === "byModified"
          ? (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)
          : order === "bySize" && a.kind === "file"
            ? b.size - a.size
            : 0;
      return delta || a.name.localeCompare(b.name);
    });
}

export function checkPreview(value: unknown, entry: ProjectEntry) {
  const data = value as Partial<Omit<ProjectEntry, "kind">> & {
    kind?: string;
    content?: unknown;
    truncated?: boolean;
  };
  if (
    entry.kind === "file" &&
    data?.path === entry.path &&
    data.name === entry.name &&
    data.size === entry.size
  ) {
    if (
      data.kind === "text" &&
      typeof data.content === "string" &&
      data.content.length <= 512 * 1024
    )
      return { kind: "text", content: data.content, truncated: !!data.truncated } as const;
    if (data.kind === "binary") return { kind: "binary" } as const;
    if (data.kind === "image") return { kind: "image" } as const;
  }
  throw new Error(phoneText("filePreviewFailed"));
}
