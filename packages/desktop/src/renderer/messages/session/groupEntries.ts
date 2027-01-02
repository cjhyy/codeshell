import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { teamEntries, type KnownTeamRun } from "@cjhyy/code-shell-session-client";
import type { TeamView } from "../../../shared/workbench-session";

/** The cards of one group's transcript, from the record its conversation follows. */
export function groupEntries(
  items: readonly SessionItem[],
  { leadSessionId, roster, directoryGroup }: TeamView,
  chat: { active: { sessionId: string }; run?: KnownTeamRun } | null,
) {
  return teamEntries(items, {
    leadSessionId,
    // A member that has no Session yet is only named by the public roster.
    roster: [...roster, ...(directoryGroup?.group.roster ?? [])],
    run: chat?.active.sessionId === leadSessionId ? chat.run : undefined,
  });
}
