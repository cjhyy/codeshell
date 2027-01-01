import type { SessionSummary } from "../../shared/workbench-session";
import { teamMentions } from "@cjhyy/code-shell-core/browser/session";
export {
  teamMentions,
  teamMentionToken,
  editTeamMentions,
  removeTeamMention,
} from "@cjhyy/code-shell-core/browser/session";

/**
 * A user-selected subset of the existing project catalog. No new targets or
 * sends. A lost, rebound or ambiguous recipient must not widen a selection.
 */
export function selectedTeamRecipients(
  lead: SessionSummary | undefined,
  rows: readonly SessionSummary[],
  displayText: string,
) {
  const team = lead?.teamView;
  if (!team || team.leadSessionId !== lead.id || !team.launchId) return;
  const requested = teamMentions(team, displayText);
  if (!requested) return;
  const ids = new Set<string>();
  if (requested.ambiguous) return ids;
  for (const member of requested.members) {
    const row = rows.find((r) => r.id === member.sessionId && !r.archived);
    if (
      !row ||
      (row.engineSessionId && row.engineSessionId !== row.id) ||
      (row.teamId ?? row.teamView?.launchId) !== team.launchId ||
      (lead.directory &&
        row.directory &&
        (lead.directory.hostId !== row.directory.hostId ||
          lead.directory.projectId !== row.directory.projectId))
    )
      return new Set<string>();
    ids.add(row.id);
  }
  return ids;
}
