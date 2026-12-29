import { MOBILE_MAX_ATTACHMENT_TOTAL_BYTES } from "@codeshell/web/lib/mobileAttachments";
import { phoneText } from "./phone-messages";

export type ProjectEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size: number;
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
