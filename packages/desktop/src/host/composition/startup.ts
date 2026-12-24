import { isHostQuickChatId } from "@cjhyy/code-shell-host/session-v2";
import { join } from "node:path";
import { userHome, writeSettingsSchemaFile } from "@cjhyy/code-shell-core";
import { PetSettingsSchema } from "@cjhyy/code-shell-pet/settings";
import {
  cleanupAttachments,
  cleanupSessionAttachments,
  cleanupStaleQuickChatSessions,
  purgeQuickChatsCommand,
} from "@cjhyy/code-shell-server/storage";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { loadProjects } from "../../main/recents-store.js";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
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

/**
 * Private, first-instance maintenance. No caller chooses a filesystem root.
 * The Quick Chat sweep also drops the Host rows of every Quick Chat; it runs
 * before any quick chat can be claimed.
 */
export function startupOperations(storage: Promise<StateStorage>): StartupOperations {
  const purgeQuickChats = async () => {
    if (!(await (await storage).request<boolean>(purgeQuickChatsCommand, null)))
      throw Error("Session storage is unavailable");
  };
  return {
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
      // Not awaited: a quick chat waits for this call (15 s at most), and one start can find
      // every notice reply of the last run. Only old ones go, so new questions are safe.
      void removeLeftoverHiddenQuestions().then(
        (removed) => {
          if (removed.length)
            dlog("desktop-host", "hidden_questions.leftovers_removed", { removed: removed.length });
        },
        (error: unknown) =>
          dlog("desktop-host", "hidden_questions.sweep_failed", {
            code: (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown",
          }),
      );
      const removed = await cleanupStaleQuickChatSessions();
      // Ids are never reused, so a failed purge only leaves hidden rows for the next start.
      await purgeQuickChats().catch((error: unknown) =>
        dlog("desktop-host", "quick_chat.startup_purge_failed", {
          code: (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown",
        }),
      );
      return removed;
    },
    async "startup/cleanupAttachments"({ sessionId }, grant) {
      if (sessionId !== undefined) assertDesktopSessionId(sessionId);
      for (const cwd of await knownWorkspaces()) {
        grant.assertCurrent();
        const cleanup = sessionId
          ? cleanupSessionAttachments(cwd, sessionId)
          : cleanupAttachments({ cwd, includeSession: (id) => !isHostQuickChatId(id) });
        await cleanup.catch(() => undefined);
      }
    },
  };
}

type StartupOperations = Pick<
  BusinessMethods,
  | "startup/workspaces"
  | "startup/settingsSchema"
  | "startup/quickChats"
  | "startup/cleanupAttachments"
>;
