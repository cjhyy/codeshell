import { createHash } from "node:crypto";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { createWorkspaceFileScope, WorkspaceFileError } from "./workspace-files.js";

type UserEvent = Extract<StreamEvent, { type: "session_user_message" }>;
type File = NonNullable<UserEvent["historyAttachments"]>["files"][number];

export type SessionAttachmentRead =
  | { status: "ok"; name: string; mime: string; bytes: Uint8Array }
  | { status: "missing" | "unavailable" | "denied" };

/** Keep the phone's list requests within the desktop thumbnail decoder limits. */
export function previewKind(file: Pick<File, "mime" | "width" | "height" | "size">) {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) return "file" as const;
  return file.size > 2 * 1024 * 1024 ||
    (file.width && file.height && file.width * file.height > 4 * 1024 * 1024)
    ? "original" as const
    : "thumbnail" as const;
}

/** Resolve only the staged leaf that the selected Item owns. Read into a
 * bounded buffer so unverified or changed bytes never reach the transport. */
export async function readSessionAttachment(
  cwd: string,
  sessionId: string,
  file: File,
  signal: AbortSignal,
): Promise<SessionAttachmentRead> {
  const path = `.code-shell/attachments/${sessionId}/${file.leaf}`;
  if (
    !/^att_[0-9a-f]{16}_[0-9a-f-]{36}$/.test(file.attachmentId) ||
    !/^[0-9a-f]{16}-[^/\\:\x00-\x1f\x7f]+$/u.test(file.leaf) ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    file.size > 20 * 1024 * 1024
  )
    return { status: "unavailable" };
  try {
    signal.throwIfAborted();
    const location = await createWorkspaceFileScope(cwd, { searchOnlyAncestors: true }).locate(
      path,
    );
    const opened = await location.open("file");
    try {
      return await opened.withFile(async (handle) => {
        if ((await handle.stat()).size !== file.size) return { status: "unavailable" };
        const bytes = Buffer.alloc(file.size);
        let offset = 0;
        while (offset < bytes.length) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(
            bytes,
            offset,
            Math.min(256 * 1024, bytes.length - offset),
            offset,
          );
          if (!bytesRead) return { status: "unavailable" };
          offset += bytesRead;
        }
        await opened.verify();
        signal.throwIfAborted();
        if (
          (await handle.stat()).size !== file.size ||
          createHash("sha256").update(bytes).digest("hex") !== file.sha256
        )
          return { status: "unavailable" };
        return { status: "ok", bytes, name: file.name, mime: file.mime };
      });
    } finally {
      await opened.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof WorkspaceFileError ||
      ["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return { status: "unavailable" };
    throw error;
  }
}
