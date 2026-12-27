import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { BusinessMethods } from "../../host/composition/business-calls.js";
import type { SessionReadAuthority, sessionV2Methods } from "./session-v2-methods.js";

export function workbenchDirectoryOperation(
  sessionReads: Pick<ReturnType<typeof sessionV2Methods>, "directorySnapshot">,
  mobileSessionAuthority: (deviceId: string, assertCurrent: () => void) => SessionReadAuthority,
  captureSessionWorkspace: Parameters<typeof workbenchContext>[2],
): Pick<BusinessMethods, "session/workbenchDirectory"> {
  return {
    "session/workbenchDirectory": async ({ projectId, sessionId }, grant) => {
      const authority = {
        ...mobileSessionAuthority("desktop", grant.assertCurrent),
        key: "desktop",
        principal: "desktop",
      };
      const { sessions: rows } = await sessionReads.directorySnapshot(authority, projectId);
      grant.assertCurrent();
      const result = await workbenchContext(
        rows,
        { projectId, sessionId },
        captureSessionWorkspace,
      );
      grant.assertCurrent();
      return result;
    },
  };
}

/** Main's runtime context only. The public directory never contains instructions. */
export async function workbenchContext(
  rows: SessionDirectoryEntry[],
  { projectId, sessionId }: { projectId?: string; sessionId?: string },
  capture: (row: SessionDirectoryEntry, unarchived: boolean) => Promise<{ assertCurrent(): void }>,
  read: (id: string) => { startedAt: number; sessionBrief?: string } | null | undefined = (id) =>
    new SessionManager().readSessionState(id),
) {
  const row = rows.find(
    (r) => r.sessionId === sessionId && r.projectId === projectId && r.archivedAt === undefined,
  );
  if (!row) return { rows };
  const workspace = await capture(row, true);
  workspace.assertCurrent();
  const state = read(row.sessionId);
  workspace.assertCurrent();
  return { rows, brief: state?.startedAt === row.createdAt ? state.sessionBrief : undefined };
}
