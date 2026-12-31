import type { QuickChatService } from "@cjhyy/code-shell-host/session-v2";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import {
  archiveDiskSession,
  deleteSessionDir,
  purgeQuickChatsCommand,
} from "@cjhyy/code-shell-server/storage";
import { preparedOperationCipher, type PreparedOperationKey } from "./operation-key.js";
import {
  createLinkOperationReviewStore,
  isQuickChatSessionId,
} from "@cjhyy/code-shell-core/internal";
import { assertDesktopSessionId } from "../../main/session-validation.js";
import type { BusinessGrant } from "./business-calls.js";
import { claimBusinessCommit } from "./business-calls.js";

type Change = { sessionId: string; archivedAt?: number; revision?: string };
type Command = "sessions/archive" | "sessions/deleteFiles";

export function sessionFileOperations(
  storage: Promise<StateStorage>,
  changed: (id: string) => Promise<void>,
  /** Output runs on its own lane; let in-flight appends land before files move. */
  drainOutput: () => Promise<void> = async () => {},
  release?: (sessionId: string) => Promise<void>,
  quickChats?: Pick<QuickChatService, "deleteParent">,
  operationKey?: () => Promise<PreparedOperationKey | null>,
  idle?: (sessionId: string) => Promise<boolean>,
) {
  const route = (command: Command) => async (
    input: Change,
    grant: BusinessGrant,
    idleConfirmed = false,
  ) => {
    const db = await storage;
    let fence: string | undefined;
    try {
      grant.assertCurrent();
      if (command === "sessions/archive" && release && input.archivedAt !== undefined) {
        assertDesktopSessionId(input.sessionId);
        if (!Number.isSafeInteger(input.archivedAt)) throw Error("Invalid archive timestamp");
        const result = await db.request<{ token?: string }>(
          "session-v2/beginArchiveRelease",
          input.sessionId,
        );
        if (!result) throw Error("Session storage is unavailable");
        fence = result.token;
        grant.assertCurrent();
        if (fence) await release(input.sessionId);
      }
      await drainOutput();
      const key =
        command === "sessions/deleteFiles" && !isQuickChatSessionId(input.sessionId)
          ? await operationKey?.()
          : undefined;
      grant.assertCurrent();
      if (
        !(await db.request<boolean>(command, {
          input,
          key,
          permit: grant.permit,
          ...(idleConfirmed && { idleConfirmed }),
          ...(fence && { fence }),
        }))
      )
        throw Error("Session storage is unavailable");
      fence = undefined;
    } finally {
      if (fence) await db.request("session-v2/directory", { kind: "cancel", token: fence });
    }
    // Private views use the dedicated quick-chat sweep after file removal.
    if (command === "sessions/deleteFiles" && isQuickChatSessionId(input.sessionId)) {
      grant.assertCurrent();
      if (!(await db.request<boolean>(purgeQuickChatsCommand, input.sessionId)))
        throw Error("Session storage is unavailable");
    }
    await changed(input.sessionId);
  };
  const remove = route("sessions/deleteFiles");
  return {
    async "sessions/deletionReview"({ sessionId }: { sessionId: string }, grant: BusinessGrant) {
      assertDesktopSessionId(sessionId);
      const db = await storage;
      grant.assertCurrent();
      const key = await operationKey?.();
      grant.assertCurrent();
      const result = await db.request<{ count: number; revision?: string }>(
        "sessions/deletionReview",
        { sessionId, key },
      );
      if (!result) throw Error("Session storage is unavailable");
      return result;
    },
    "sessions/archive": route("sessions/archive"),
    async "sessions/deleteFiles"(input: Change, grant: BusinessGrant) {
      grant.assertCurrent();
      assertDesktopSessionId(input.sessionId);
      if (isQuickChatSessionId(input.sessionId)) return remove(input, grant);
      // Main holds the deletion fence. Before retiring any child views, verify
      // that the Host has stopped every producer covered by the review.
      const reviewed = input.revision !== undefined;
      if (reviewed && !(await idle?.(input.sessionId))) throw Error("Session is running");
      grant.assertCurrent();
      const unlink = () => remove(input, grant, reviewed);
      return quickChats ? quickChats.deleteParent(input.sessionId, unlink) : unlink();
    },
  };
}

export function deletionStore(root: string, key?: PreparedOperationKey | null) {
  return createLinkOperationReviewStore(root, {
    ledgerCipher: preparedOperationCipher(key ?? null),
  });
}

/** Both legacy flat files and current Session directories live under the writer's fixed root. */
export async function changeSessionFiles(
  root: string,
  command: Command,
  operation: {
    input: Change;
    permit: Int32Array;
    fence?: string;
    idleConfirmed?: true;
    key?: PreparedOperationKey | null;
  },
  directory: Pick<
    import("@cjhyy/code-shell-host/session-v2").SessionV2Directory,
    "archiveRegistered" | "deleteSession"
  >,
) {
  const { sessionId, archivedAt } = operation.input;
  assertDesktopSessionId(sessionId);
  if (archivedAt !== undefined && !Number.isSafeInteger(archivedAt))
    throw Error("Invalid archive timestamp");
  claimBusinessCommit(operation.permit);
  if (command === "sessions/archive")
    await archiveDiskSession(sessionId, archivedAt, root, directory, operation.fence);
  else if (!isQuickChatSessionId(sessionId))
    await directory.deleteSession(sessionId, async () => {
      deletionStore(root, operation.key).acceptDeletion(
        sessionId,
        operation.input.revision,
        operation.idleConfirmed === true ? "closed" : undefined,
      );
      await deleteSessionDir(sessionId, root);
    });
  else await deleteSessionDir(sessionId, root);
  return true;
}
