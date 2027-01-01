import type { Dispatch, SetStateAction } from "react";
import { botNeedsDesktop } from "@cjhyy/code-shell-core/browser/session";
import { buildTeamBriefings, type TeamMemberSlot } from "../../shared/digital-human-team-briefing";
import { EMPTY_ATTACHMENTS, type ComposerDraftsMap } from "../app/appUtils";
import { useT } from "../i18n";
import { bucketKey, createSession } from "../transcripts";
import { useToast } from "../ui/ToastProvider";
import { workbenchDirectory } from "../workbenchDirectory";
import { newTeamLaunchId } from "./teamSessions";
import type { DigitalHumanSelection, DigitalHumanProfileEntry } from "./types";

/** Both navigation modes create the same local drafts. A Host turn starts on submit. */
export function useDigitalHumanLaunch({
  activeProjectId,
  sessionWorkspaceProfiles,
  locallyCreatedSessionIdsRef,
  activeBucketRef,
  setComposerDrafts,
  setViewMode,
}: {
  activeProjectId: string | null;
  sessionWorkspaceProfiles: readonly Pick<DigitalHumanProfileEntry, "name" | "label" | "runtime">[];
  locallyCreatedSessionIdsRef: { current: Set<string> };
  activeBucketRef: { current: string };
  setComposerDrafts: Dispatch<SetStateAction<ComposerDraftsMap>>;
  setViewMode(mode: "chat"): void;
}) {
  const toast = useToast();
  const { t } = useT();
  return function startDigitalHuman(
    selection: DigitalHumanSelection,
    starterPrompt?: string,
    profiles: readonly Pick<
      DigitalHumanProfileEntry,
      "name" | "label" | "runtime"
    >[] = sessionWorkspaceProfiles,
  ) {
    if (!activeProjectId) {
      toast({ message: t("digitalHumans.pickProject"), variant: "error" });
      return;
    }
    const members = selection.kind === "single" ? [selection.id] : selection.members;
    if (members.length === 0) return;
    const leadOnly = selection.kind === "team" ? selection.leadOnly : undefined;
    const team = selection.kind === "team" ? selection.team : undefined;
    if (team?.lead && profiles.some((p) => members.includes(p.name) && botNeedsDesktop(p))) {
      toast({ message: t("digitalHumans.team.directOnly"), variant: "error" });
      return;
    }
    const launchId = team?.lead ? newTeamLaunchId() : team?.id;
    // The lead is activated (and gets the composer draft) rather
    // than whoever happens to be first — that is the Session the
    // user actually talks to.
    const leadIndex = team?.lead ? Math.max(0, members.indexOf(team.lead)) : 0;
    let activeCreatedId: string | null = null;
    const roster: TeamMemberSlot[] = [];
    members.forEach((profileName, index) => {
      const label = profiles.find((p) => p.name === profileName)?.label ?? profileName;
      const title =
        selection.kind === "single"
          ? selection.label
          : `${team?.name ?? selection.label} · ${label}`;
      const created = createSession(activeProjectId, title, {
        activate: index === leadIndex,
        workspaceProfile: profileName,
        profileChoice: { kind: "profile", name: profileName },
        ...(team
          ? {
              teamId: launchId,
              teamRole: profileName === team.lead ? "lead" : "member",
            }
          : {}),
      });
      locallyCreatedSessionIdsRef.current.add(created.sessionId);
      if (index === leadIndex) activeCreatedId = created.sessionId;
      roster.push({ profileName, sessionId: created.sessionId, label });
    });
    if (!activeCreatedId) return;
    const bucket = bucketKey(activeProjectId, activeCreatedId);
    activeBucketRef.current = bucket;
    if (team) {
      // The brief is configuration for the agent, so it goes to
      // the prompt (SessionState.sessionBrief → a system section),
      // not the composer. Pre-filling the input box read as if the
      // user had typed a specification, and one stray edit or Enter
      // destroyed it. Nothing auto-sends either way: summoning a
      // team must not fire N runs behind the user's back.
      const briefings = buildTeamBriefings(team, roster, starterPrompt, leadOnly);
      const teamView = team.lead
        ? {
            launchId,
            leadOnly,
            name: team.name,
            leadSessionId: activeCreatedId,
            roster,
            steps: team.workflow,
          }
        : undefined;
      if (briefings.length > 0) {
        for (const { sessionId, text: brief, sessionMessagePlan } of briefings) {
          workbenchDirectory.edit(activeProjectId, sessionId, (row) => ({
            ...row,
            sessionBrief: brief,
            ...(teamView && { teamView }),
            ...(sessionMessagePlan && {
              botDraft: {
                team,
                teamId: launchId!,
                leadOnly,
                ids: roster.map((slot) => slot.sessionId),
                expectedLabels: roster.map((slot) => slot.label.trim()),
                goal: starterPrompt,
              },
            }),
          }));
        }
      }
    } else if (starterPrompt) {
      setComposerDrafts((previous) => ({
        ...previous,
        [bucket]: { text: starterPrompt, attachments: EMPTY_ATTACHMENTS },
      }));
    }
    setViewMode("chat");
  };
}
