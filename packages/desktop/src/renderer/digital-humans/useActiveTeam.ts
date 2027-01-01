import { useMemo, useRef } from "react";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { workbenchClient } from "../session-connection";
import { resolveTeamView, teamSidebarLabels } from "./teamSessions";
import type { BotWorkspace } from "./useBotWorkspace";
import { useGroupRoster } from "./useGroupRoster";

export function useActiveTeam(
  cloudSelected: boolean,
  activeSessionSummary: SessionSummary | undefined | null,
  activeProjectSessions: SessionSummary[] | undefined,
  sessionWorkspaceProfiles: readonly { name: string; label?: string }[],
) {
  const localTeam = useMemo(
    () =>
      cloudSelected
        ? undefined
        : resolveTeamView(
            activeSessionSummary,
            activeProjectSessions ?? [],
            sessionWorkspaceProfiles,
          ),
    [cloudSelected, activeSessionSummary, activeProjectSessions, sessionWorkspaceProfiles],
  );
  const activeTeam = useGroupRoster(workbenchClient(), localTeam, activeProjectSessions);
  const teamShortcutOrder = useRef<{ projectId: string; ids: string[] } | undefined>(undefined);
  const activeTeamLabels = useMemo(
    () =>
      !cloudSelected && activeProjectSessions
        ? teamSidebarLabels(activeProjectSessions, sessionWorkspaceProfiles)
        : undefined,
    [cloudSelected, activeProjectSessions, sessionWorkspaceProfiles],
  );
  return { activeTeam, activeTeamLabels, teamShortcutOrder };
}

export function useBotIdentity(
  bot: BotWorkspace,
  activeTeam: TeamView | undefined,
  activeSessionId: string | null,
  cloudSelected: boolean,
) {
  const botActor = activeTeam?.roster.find((m) => m.sessionId === activeSessionId);
  const botName = botActor?.label ?? bot.directory.active?.label ?? "CodeShell";
  const botId = botActor?.profileName ?? bot.directory.active?.id ?? "codeshell";
  const portrait = bot.directory.active?.portrait;
  const tone = bot.directory.active?.tone;
  const botIdentity = useMemo(
    () =>
      bot.enabled && !cloudSelected
        ? { id: botId, label: botName, sessionId: activeSessionId, portrait, tone }
        : null,
    [bot.enabled, cloudSelected, botId, botName, activeSessionId, portrait, tone],
  );

  return { botName, botIdentity };
}
