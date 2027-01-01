import { useLayoutEffect, useRef } from "react";
import {
  botDraftPreview,
  projectChats,
  type BotDraft,
  type BotChat,
  type PendingBotChat,
} from "../lib/botChats.js";
import type { BotChats } from "./useBotChats.js";

type LocalDraft = false | { text: string };
type Saved = { owner: symbol; draft: BotDraft; key: string; at: number };

/** Only remember pointers to the client's existing, unsent drafts. A pointer
 * never authorizes reopening a Host Session. Remote clients request a fresh
 * draft and move the local content only when it is safe to do so. */
export function useBotDraftList<T extends BotChats | undefined>(
  bots: T,
  key: string | undefined,
  localDraft: (key: string) => LocalDraft,
  rowDraft: (row: NonNullable<BotChat["row"]>) => LocalDraft = (row) => localDraft(row.sessionId),
): T {
  const index = useRef(new Map<string, Saved>());
  const registered = new Set(bots?.rows.map((row) => row.sessionId));
  const current = bots?.draft;
  const owner = bots?.epoch;
  useLayoutEffect(() => {
    const records = index.current;
    for (const [id, old] of records) {
      if (
        !owner ||
        old.owner !== owner ||
        registered.has(id) ||
        (bots?.ready && !bots.projects.some((p) => p.projectId === old.draft.projectId)) ||
        (bots?.activeId !== id && !localDraft(old.key))
      )
        records.delete(id);
    }
    if (current && owner && key && !registered.has(current.sessionId)) {
      const at = records.get(current.sessionId)?.at ?? Date.now();
      records.set(current.sessionId, { owner, key, draft: current, at });
    }
  });
  if (!bots?.enabled || !bots.ready || !bots.hostId || !bots.projectId || !owner) return bots;
  const resumable = !bots.loading && !bots.failed;
  const available = new Set(bots.groupContacts.map((person) => person.name));
  const resumed: BotChat[] = [];
  const privateDrafts = new Map<string, PendingBotChat[]>();
  let justClosedKey: string | undefined;
  for (const { draft, key: stored, owner: authority, at } of index.current.values()) {
    if (
      !resumable ||
      authority !== owner ||
      // On phone Back the Session id can remain selected after its empty
      // creation was retired. Only a live draft can reopen in place.
      draft.sessionId === current?.sessionId ||
      draft.projectId !== bots.projectId ||
      registered.has(draft.sessionId)
    )
      continue;
    const saved = localDraft(stored);
    if (!saved) continue;
    const preview = botDraftPreview(saved.text);
    if (draft.start.kind === "direct" && available.has(draft.start.profile)) {
      if (!current && draft.sessionId === bots.activeId) justClosedKey = stored;
      const id = draft.start.profile;
      const list = privateDrafts.get(id) ?? [];
      list.push({ key: stored, start: draft.start, at, preview });
      privateDrafts.set(id, list);
      continue;
    }
    const chat = projectChats({
      catalog: bots.library,
      rows: [],
      projectId: bots.projectId,
      hostId: bots.hostId,
      activeId: draft.sessionId,
      draft,
    }).find((row) => row.active);
    // A removed contact or a retired team may have several private drafts.
    // Each must remain reachable without replacing an existing Host row or
    // letting a member shortcut route a new conversation to an old draft.
    if (chat)
      resumed.push({
        ...chat,
        key: chat.kind === "direct" ? "draft:" + draft.sessionId : chat.key,
        active: false,
        resumeKey: stored,
        draftPreview: preview,
      });
  }

  // A profile may have several unfinished new chats as well as its Host
  // history. Give attention items and ongoing work precedence in the list.
  // The info sheet always makes the other drafts individually reachable.
  const listed: BotChat[] = [];
  let currentChat = bots.current;
  for (const chat of bots.chats) {
    const id = chat.kind === "direct" && chat.people[0]?.name;
    const localDrafts = id && chat.enabled ? privateDrafts.get(id)?.reverse() : undefined;
    const latest = localDrafts?.[0];
    const row = chat.row;
    const marked = row ? rowDraft(row) : chat.active && !!key && localDraft(key);
    if (
      !chat.active &&
      latest &&
      !marked &&
      !row?.pendingApprovals &&
      !row?.pendingQuestions &&
      // Back can retire a new chat before the previous conversation's
      // final idle notification arrives. Keep the row the user just edited
      // as the tap target. Decisions and the active chat still take priority.
      (latest.key === justClosedKey ||
        !row ||
        (row.runState !== "running" && row.runState !== "waiting"))
    ) {
      resumed.push({
        ...chat,
        row: undefined,
        preview: undefined,
        draftPreview: latest.preview,
        draft: latest.start,
        resumeKey: latest.key,
      });
      continue;
    }
    const entry =
      latest || marked
        ? {
            ...chat,
            draftPreview: marked ? botDraftPreview(marked.text) : undefined,
            localDrafts,
          }
        : chat;
    if (chat.active) currentChat = currentChat?.leadOnly ? { ...currentChat, ...entry } : entry;
    listed.push(entry);
  }
  return { ...bots, current: currentChat, chats: resumed.concat(listed) };
}
