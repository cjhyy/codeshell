import type { PanelBucketState } from "../app/appUtils";
import { bucketKey, type SessionIndex } from "../transcripts";
import { panelTerminalChoices, type PanelTerminalTarget } from "./panelTerminalNavigation";

/** Find only retained docks in the selected project's visible local directory.
 * Reading the palette must not hydrate a conversation or mount a terminal. */
export function otherPanelTerminals(
  projectId: string,
  current: string,
  index: SessionIndex | undefined,
  states: Record<string, PanelBucketState>,
  select: (sessionId: string, bucket: string, target: PanelTerminalTarget) => void,
) {
  return (index?.sessions ?? []).flatMap((session) => {
    if (session.archived || session.pendingFirstRun || session.id.startsWith("cloud:")) return [];
    const bucket = bucketKey(projectId, session.id);
    const state = states[bucket];
    if (!state || bucket === current) return [];
    return panelTerminalChoices(state, (target) => select(session.id, bucket, target)).map(
      (tab) => ({
        ...tab,
        // The same sub-tab IDs are valid in different conversations.
        id: JSON.stringify([session.id, tab.id]),
        owner: session.title || session.id,
      }),
    );
  });
}
