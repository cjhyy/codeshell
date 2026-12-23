import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  messageFileLinks,
  workspaceFileLink,
  type MobileFilePreview,
} from "@cjhyy/code-shell-core/session-v2";
import {
  createWorkspaceFileScope,
  WorkspaceFileError,
} from "@cjhyy/code-shell-host/workspace-files";

/**
 * Read the current working copy only after resolving the original public message.
 *
 * Only ordinary files of the Session's own workspace are read. A link into a
 * hidden or vendored directory (another worktree under `.worktrees`, say) or out
 * of the workspace is refused as it stands: no other root is guessed, no prefix
 * is dropped to find a file of the same name, no symbolic link is followed.
 */
export async function readLinkedText(
  cwd: string,
  text: string,
  target: string,
  assertCurrent: () => void,
): Promise<MobileFilePreview> {
  const link = workspaceFileLink(target);
  if (!link || !Array.from(messageFileLinks(text)).some((entry) => entry.target === target))
    return { status: "denied" };
  const path = relative(cwd, resolve(cwd, link.path));
  if (
    !path ||
    isAbsolute(path) ||
    path
      .split(sep)
      .some(
        (part) =>
          part.startsWith(".") || /^(node_modules|vendor)$/i.test(part) || part.includes(":"),
      )
  )
    return { status: "unsupported" };
  try {
    assertCurrent();
    const location = await createWorkspaceFileScope(cwd, { searchOnlyAncestors: true }).locate(
      path,
    );
    const opened = await location.open("file");
    try {
      return await opened.withFile<MobileFilePreview>(async (handle) => {
        const before = await handle.stat();
        if (before.size > 512 * 1024) return { status: "too-large" };
        const bytes = Buffer.alloc(before.size);
        for (let offset = 0; offset < bytes.length; ) {
          assertCurrent();
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) return { status: "unavailable" };
          offset += bytesRead;
        }
        await opened.verify();
        const after = await handle.stat();
        if (before.size !== after.size || before.ctimeMs !== after.ctimeMs)
          return { status: "unavailable" };
        if (bytes.includes(0)) return { status: "binary" };
        try {
          return { status: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
        } catch {
          return { status: "binary" };
        }
      });
    } finally {
      await opened.close();
    }
  } catch (error) {
    assertCurrent();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    if (error instanceof WorkspaceFileError) {
      if (error.reason === "entry-changed" || error.reason === "closed")
        return { status: "unavailable" };
      if (error.reason !== "invalid-root" && error.reason !== "root-changed")
        return { status: "unsupported" };
    }
    if (error instanceof WorkspaceFileError || code === "EACCES" || code === "EPERM")
      return { status: "denied" };
    return { status: "unavailable" };
  }
}
