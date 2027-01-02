import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  unassignedSessionProject,
  type BotCatalog,
  type BotInput,
  type BotStart,
  type SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "../session/client.js";
import {
  botMemberChat,
  canStartBot,
  withBotTones,
  projectChats,
  type BotDraft,
  type BotTranscript,
} from "../lib/botChats.js";
import { remotePlatform } from "../lib/platform.js";
import { useTeamRun } from "./useTeamRun.js";

const empty: BotCatalog = { contacts: [], teams: [] };
type Group = Awaited<ReturnType<SessionClient["botGroup"]>>;
type Read<T> = { epoch: symbol; key: string; value?: T; error?: boolean };
type Project = { projectId: string; name: string };
type Props = {
  client?: SessionClient;
  online: boolean;
  projects: readonly Project[];
  activeProject?: string | null;
  activeId?: string;
  rows: readonly SessionDirectoryEntry[];
  draft?: BotDraft;
};

/** Presentation preference only. Catalogs, roster and chat content stay in
 * the same authenticated Session client as the ordinary Session view. */
const preference = "codeshell.navigation.bots";
function preferenceFor(key: string) {
  try {
    return remotePlatform().storage()?.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function useBotChats({
  client,
  online,
  projects,
  activeProject,
  activeId,
  rows,
  draft,
}: Props) {
  const epoch = client?.authorityEpoch;
  const hello = client?.hello;
  const hostId = hello?.hostId;
  // A lost wire removes the hello before a new one arrives. Keep the
  // composer and attribution of already displayed messages on the same
  // authority. This has no directory rows and cannot be used for input.
  const last = useRef<
    | {
        epoch: symbol;
        pref: string;
        chatId?: string;
        transcript?: BotTranscript;
      }
    | undefined
  >(undefined);
  const previous = epoch && last.current?.epoch === epoch ? last.current : undefined;
  const pref = hostId ? preference + "." + hostId : previous?.pref;
  const saved = useMemo(() => !!pref && preferenceFor(pref), [pref, client]);
  const [mode, setMode] = useState<{ key?: string; value: boolean; client?: SessionClient }>();
  // The phone can already receive a tap while it is still pairing. Carry
  // that explicit choice across the first hello, never between authorities.
  const pending = mode && !mode.key && mode.client === client;
  const enabled = !!client && (mode && (pending || mode.key === pref) ? mode.value : saved);
  useEffect(() => {
    if (!mode || !pref || (!pending && mode.key !== pref)) return;
    if (pending) setMode({ key: pref, value: mode.value });
    else
      try {
        remotePlatform()
          .storage()
          ?.setItem(pref, mode.value ? "1" : "0");
      } catch {
        /* Storage is optional on a paired page. */
      }
  }, [pref, mode, pending]);
  const [browse, setBrowse] = useState<{ epoch?: symbol; projectId: string; activeId?: string }>();
  const [attempt, retry] = useState(0);
  const [catalogData, setCatalog] = useState<Read<BotCatalog>>();
  const [groupData, setGroup] = useState<Read<Group>>();
  const choices = projects.filter((p) => p.projectId !== unassignedSessionProject);
  const active = rows.find(
    (row) =>
      row.sessionId === activeId &&
      row.hostId === hostId &&
      !row.parentSessionId &&
      row.archivedAt === undefined,
  );
  const requested =
    (browse && browse.epoch === epoch && browse.activeId === activeId && browse.projectId) ||
    active?.projectId ||
    draft?.projectId ||
    activeProject;
  const project = choices.find((p) => p.projectId === requested) ?? choices[0];
  const projectId = project?.projectId;
  const selected = active?.team?.role === "lead" ? active : undefined;
  const pendingDraft = draft && draft.sessionId === activeId && !active ? draft : undefined;
  const needsCatalog = enabled || !!pendingDraft;
  const key = JSON.stringify([hostId, projectId, attempt]);
  const groupKey = JSON.stringify([
    key,
    selected?.team?.id,
    selected?.sessionId,
    selected?.createdAt,
    // Archiving, restoring or first registering a member changes what
    // can be mentioned. Normal turn/status updates do not require a read.
    selected &&
      rows
        .filter(
          (row) =>
            row.team?.role === "member" &&
            row.team.id === selected.team?.id &&
            row.hostId === hostId &&
            row.projectId === selected.projectId &&
            row.archivedAt === undefined,
        )
        .map((row) => JSON.stringify([row.sessionId, row.createdAt, row.profileChoice]))
        .sort(),
  ]);
  const ready = !!(hostId && online && epoch && projectId);
  const catalog =
    ready && catalogData?.epoch === epoch && catalogData?.key === key ? catalogData : undefined;
  const detail =
    ready && selected && groupData?.epoch === epoch && groupData?.key === groupKey
      ? groupData
      : undefined;
  useEffect(() => {
    if (!needsCatalog || !client || !ready || !projectId || !epoch) {
      setCatalog(undefined);
      return;
    }
    let live = true;
    void Promise.resolve()
      .then(() => client.botCatalog(projectId))
      .then(
        (value) => {
          if (live) setCatalog({ key, epoch, value });
        },
        () => {
          if (live) setCatalog({ key, epoch, error: true });
        },
      );
    return () => {
      live = false;
    };
  }, [needsCatalog, client, epoch, hello, ready, key, projectId]);

  // Remain bound to an existing group when the user switches back to
  // Session. A directory refresh may replace the row object at any time.
  useEffect(() => {
    if (!client || !ready || !selected || !epoch) {
      setGroup(undefined);
      return;
    }
    let live = true;
    void Promise.resolve()
      .then(() => client.botGroup(selected))
      .then(
        (value) => {
          if (live) setGroup({ key: groupKey, epoch, value });
        },
        () => {
          if (live) setGroup({ key: groupKey, epoch, error: true });
        },
      );
    return () => {
      live = false;
    };
  }, [client, epoch, hello, ready, groupKey]);

  const run = useTeamRun(client, enabled && ready ? selected : undefined);
  const group = detail?.value?.group;
  const library = catalog?.value ?? empty;
  const groupContacts = useMemo(
    () => withBotTones(library.contacts).filter((c) => !c.startOnDesktop),
    [library.contacts],
  );
  const chats =
    enabled && ready && projectId && hostId && client
      ? projectChats({
          catalog: library,
          hostId,
          projectId,
          rows,
          activeId,
          draft,
          group: group ?? undefined,
          unavailable: detail?.value?.unavailable,
          unrelayable: detail?.value?.unrelayable,
          excerpt: (row) => client.cachedReplyExcerpt(row),
          // On the list entry itself: the draft list rebuilds the open chat from it.
        }).map((chat) => (chat.active && chat.row?.team ? { ...chat, run } : chat))
      : [];
  const [expanded, setExpanded] = useState<{ epoch?: symbol; key: string }>();
  const currentChat = chats.find((chat) => chat.active) ?? botMemberChat(chats, activeId);
  const activityHidden = !expanded || expanded.epoch !== epoch || expanded.key !== currentChat?.key;
  const current = currentChat?.leadOnly
    ? {
        ...currentChat,
        activityHidden,
        toggleActivity: () =>
          setExpanded(activityHidden ? { epoch, key: currentChat.key } : undefined),
      }
    : currentChat;
  const awaiting = enabled && !ready && !!activeId && previous?.chatId === activeId;
  const transcript: BotTranscript | undefined = current
    ? {
        people: current.people,
        receipts: current.receipts,
        run: current.run,
        ...(current.leadOnly && { activityHidden }),
      }
    : awaiting && !hello && !client?.isRevoked(activeId)
      ? previous.transcript
      : awaiting
        ? { people: [] }
        : undefined;
  useLayoutEffect(() => {
    if (!epoch || !pref) last.current = undefined;
    else if (ready || !awaiting)
      last.current = { epoch, pref, chatId: current && activeId, transcript };
  });
  const unavailable = detail?.value?.unavailable ?? [];
  const loadingGroup = !!selected && !detail;
  const legacyGroup = !!selected && !group && !loadingGroup;
  // Changing presentation must not bypass draft checks. Keep the original
  // intent and local text even when a template has been replaced or removed.
  const draftIssue =
    pendingDraft && catalog
      ? catalog.error
        ? "retry"
        : pendingDraft.projectId !== projectId || !canStartBot(pendingDraft.start, library)
          ? "changed"
          : undefined
      : undefined;
  const blocked =
    awaiting ||
    !!draftIssue ||
    (!!pendingDraft && !catalog) ||
    (!!selected && (!ready || loadingGroup || (enabled && legacyGroup)));
  const input: BotInput | undefined = pendingDraft
    ? pendingDraft.start
    : selected?.team && group
      ? { kind: "reply", teamId: selected.team.id }
      : undefined;
  return {
    enabled,
    awaiting,
    transcript,
    epoch,
    activeId,
    hostId,
    rows,
    draft: pendingDraft,
    setEnabled(value: boolean) {
      setMode({ key: pref, value, client: pref ? undefined : client });
    },
    projects: choices,
    project,
    projectId,
    selectProject(id: string) {
      setBrowse({ epoch, projectId: id, activeId });
    },
    refresh() {
      retry((n) => n + 1);
    },
    ready,
    loading: enabled && ready && !catalog,
    failed: !!catalog?.error,
    library,
    groupContacts,
    chats,
    current,
    input,
    blocked,
    unavailable,
    loadingGroup,
    draftIssue,
    legacyGroup,
    group,
    scope: key,
  };
}
export type BotChats = ReturnType<typeof useBotChats>;
export type BotStartAction = (
  projectId: string,
  start: BotStart,
  title: string,
  resumeKey?: string,
) => void;
