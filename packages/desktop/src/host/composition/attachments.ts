import { isHostQuickChatId } from "@cjhyy/code-shell-host/session-v2";
import { realpath, stat, writeFile } from "node:fs/promises";
import {
  cleanupAttachments,
  listRecentAttachments,
  markAttachmentsSent,
  stageImageDataUrl,
} from "@cjhyy/code-shell-server/storage";
import { requireRendererProjectPath } from "../../main/renderer-project-path.js";
import { requireRendererOrSessionPath } from "../../main/renderer-session-path.js";
import { readImageDataUrl } from "../../main/image-read-service.js";
import { parseDataUrl, suggestImageFilename } from "../../main/image-save.js";
import type { AttachmentOperations } from "../../shared/attachment-operations.js";
import { claimBusinessCommit, type BusinessGrant, type BusinessMethods } from "./business-calls.js";

function commitOnce(grant: BusinessGrant) {
  let claimed = false;
  return () => {
    if (claimed) return;
    grant.assertCurrent();
    claimBusinessCommit(grant.permit);
    claimed = true;
  };
}
function exportImage(src: string) {
  if (typeof src !== "string" || !src || src.length > Math.ceil((10 * 1024 * 1024 * 4) / 3) + 1024)
    throw new Error("images:save requires a bounded data URL");
  const parsed = parseDataUrl(src);
  if (!parsed) throw new Error("images:save: src is not a data URL");
  return parsed;
}
type AttachmentTarget = Pick<
  AttachmentOperations["attachments/stage"]["input"],
  "cwd" | "sessionId" | "caller"
>;
type Write = <T>(
  target: AttachmentTarget,
  grant: BusinessGrant,
  run: (cwd: string, check: () => void) => Promise<T>,
) => Promise<T>;

const projectAttachment = (id: string) => !isHostQuickChatId(id.toLowerCase());

export function attachmentOperations(quickChatWrite: Write) {
  const write: Write = async (target, grant, run) => {
    if (!projectAttachment(target.sessionId) && !isHostQuickChatId(target.sessionId))
      throw Error("Invalid Quick Chat attachment id");
    const commit = commitOnce(grant);
    if (isHostQuickChatId(target.sessionId))
      return quickChatWrite(target, grant, (cwd, check) =>
        run(cwd, () => {
          check();
          commit();
        }),
      );
    const cwd = await requireRendererProjectPath(target.cwd);
    grant.assertCurrent();
    return run(cwd, commit);
  };
  return {
    async "attachments/stage"(input, grant) {
      const { sessionId, name, origin, dataUrl, mime } = input;
      return write(input, grant, (cwd, commit) =>
        stageImageDataUrl({ cwd, sessionId, name, origin, dataUrl, mime }, commit),
      );
    },
    async "attachments/inspect"({ cwd, sessionId }, grant) {
      const path = await requireRendererProjectPath(cwd);
      grant.assertCurrent();
      if (sessionId && !projectAttachment(sessionId)) throw Error("Use Quick Chat history");
      return listRecentAttachments({ cwd: path, sessionId, includeSession: projectAttachment });
    },
    async "attachments/cleanup"({ cwd, sessionId }, grant) {
      const path = await requireRendererProjectPath(cwd);
      grant.assertCurrent();
      if (sessionId && !projectAttachment(sessionId))
        throw Error("Release the Quick Chat view instead");
      return cleanupAttachments(
        { cwd: path, sessionId, includeSession: projectAttachment },
        commitOnce(grant),
      );
    },
    async "attachments/cleanupQuickChat"({ cwd, sessionId, device, inode }, grant) {
      if (
        !projectAttachment(sessionId) ||
        !sessionId.startsWith("qchat-") ||
        (await realpath(cwd)) !== cwd
      )
        return;
      const info = await stat(cwd);
      if (!info.isDirectory() || info.dev !== device || info.ino !== inode) return;
      await cleanupAttachments({ cwd, sessionId }, commitOnce(grant));
    },
    async "attachments/markSent"(input, grant) {
      return write(input, grant, (cwd, commit) =>
        markAttachmentsSent(cwd, input.sessionId, input.attachments, commit),
      );
    },
    async "images/read"({ path, cwd, sessionId }, grant) {
      if (isHostQuickChatId(sessionId)) throw Error("Use Quick Chat history");
      const root = cwd ? await requireRendererOrSessionPath(cwd, sessionId) : undefined;
      grant.assertCurrent();
      return readImageDataUrl(path, { cwd: root, sessionId });
    },
    "images/exportName"({ src, name, mime }) {
      const parsed = exportImage(src);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      return suggestImageFilename({ name: name ?? null, mime: mime ?? parsed.mime, stamp });
    },
    async "images/writePicked"({ src, filePath }, grant) {
      const parsed = exportImage(src);
      claimBusinessCommit(grant.permit);
      await writeFile(filePath, parsed.buffer);
    },
  } satisfies Pick<BusinessMethods, keyof AttachmentOperations>;
}
