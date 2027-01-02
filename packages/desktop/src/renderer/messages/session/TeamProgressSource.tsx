import { useLayoutEffect, useRef } from "react";
import type { SessionState } from "@cjhyy/code-shell-session-client";
import type { TeamView } from "../../../shared/workbench-session";
import { useTeamChat } from "../../digital-humans/teamChat";
import { teamProgress } from "./teamReceipts";
import { useScope } from "./scope";

/** Use the same page as the visible group transcript. No second watch, no
 * retained message text and no panel update when only model tokens change. */
export function TeamProgressSource({
  state,
  online,
  team,
}: {
  state: SessionState;
  online: boolean;
  team: TeamView;
}) {
  const chat = useTeamChat();
  const { teamEntries } = useScope();
  const publish =
    chat?.active.sessionId === team.leadSessionId && chat.team.launchId === team.launchId
      ? chat.reportProgress
      : undefined;
  const previous = useRef<string | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      previous.current = undefined;
      publish?.(undefined);
    },
    [publish],
  );
  useLayoutEffect(() => {
    if (!publish) return;
    const progress =
      online && state.phase === "ready" && !state.syncing
        ? teamProgress(state, team, teamEntries)
        : undefined;
    const key = JSON.stringify(progress);
    if (previous.current !== key) {
      previous.current = key;
      publish(progress);
    }
  }, [publish, state, team, online, teamEntries]);
  return null;
}
