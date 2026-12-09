import { join } from "node:path";
import { userHome, writeSettingsSchemaFile } from "@cjhyy/code-shell-core";
import { PetSettingsSchema } from "@cjhyy/code-shell-pet/settings";
import {
  cleanupAttachments,
  cleanupSessionAttachments,
  cleanupStaleQuickChatSessions,
} from "@cjhyy/code-shell-server/storage";
import { loadProjects } from "../../main/recents-store.js";
import { resolveNoRepoCwd } from "../../main/no-repo-cwd.js";
import { assertDesktopSessionId } from "../../main/session-validation.js";
import { removeLeftoverHiddenQuestions } from "./hidden-question-sweep.js";
import { removeRetiredFocusSummary } from "./retired-focus-summary.js";
import { dlog } from "../../main/desktop-logger.js";
import type { BusinessMethods } from "./business-calls.js";

async function knownWorkspaces(): Promise<string[]> {
  const workspaces = new Set<string>();
  for (const project of await loadProjects().catch(() => [])) {
    if (typeof project.path === "string" && project.path) workspaces.add(project.path);
  }
  workspaces.add(resolveNoRepoCwd());
  return [...workspaces];
}

/** Private, first-instance maintenance. No caller chooses a filesystem root. */
export const startupOperations = {
  "startup/workspaces": knownWorkspaces,
  "startup/settingsSchema"() {
    writeSettingsSchemaFile(join(userHome(), ".code-shell"), { pet: PetSettingsSchema });
  },
  // Hidden question Sessions (Focus organize, notice replies) are leftovers like a quick chat.
  "startup/quickChats": async () => {
    // Not Sessions, so not in the result. Best effort: the next start tries again.
    // Counts and error codes only: a left-behind receipt keeps every usage total incomplete.
    await removeRetiredFocusSummary().then(
      (removed) => {
        if (removed) dlog("desktop-host", "focus_summary.retired_removed", { removed });
      },
      (error: unknown) =>
        dlog("desktop-host", "focus_summary.retired_cleanup_failed", {
          code: (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown",
        }),
    );
    return [
      ...(await cleanupStaleQuickChatSessions()),
      // Best effort: a sweep that cannot read the folder leaves the quick chats' result alone.
      ...(await removeLeftoverHiddenQuestions().catch(() => [])),
    ];
  },
  async "startup/cleanupAttachments"({ sessionId }, grant) {
    if (sessionId !== undefined) assertDesktopSessionId(sessionId);
    for (const cwd of await knownWorkspaces()) {
      grant.assertCurrent();
      const cleanup = sessionId
        ? cleanupSessionAttachments(cwd, sessionId)
        : cleanupAttachments({ cwd });
      await cleanup.catch(() => undefined);
    }
  },
} satisfies Pick<
  BusinessMethods,
  | "startup/workspaces"
  | "startup/settingsSchema"
  | "startup/quickChats"
  | "startup/cleanupAttachments"
>;
