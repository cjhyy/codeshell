import type { SessionSummary } from "../../shared/workbench-session";
import { teamMentions, teamMentionCompletion } from "@cjhyy/code-shell-core/browser/session";
export {
  teamMentions,
  teamMentionToken,
  editTeamMentions,
  removeTeamMention,
} from "@cjhyy/code-shell-core/browser/session";

/** The list may omit unavailable peers, but their names still count
 * when disambiguating a recipient in the Host's original roster. */
export function completeTeamMember(
  chat: Pick<import("./teamChat").TeamChat, "canMention" | "mentionTeam" | "recipients"> | null,
  text: string,
  at: number,
) {
  if (!chat?.canMention || !chat.recipients.length) return;
  return teamMentionCompletion(chat.mentionTeam, chat.recipients, text, at);
}

/** One draft decision drives the warning, picker and both submit paths. */
export function previewTeamRecipients(
  chat: Pick<import("./teamChat").TeamChat, "canMention" | "mentionTeam" | "recipients"> | null,
  text: string,
) {
  if (!chat?.canMention) return;
  const selection = teamMentions(chat.mentionTeam, text);
  if (!selection) return;
  const missing = selection.members.some(
    (member) => !chat.recipients.some((row) => row.sessionId === member.sessionId),
  );
  return { ...selection, blocked: missing || selection.ambiguous };
}
export type RecipientPreview = ReturnType<typeof previewTeamRecipients>;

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
