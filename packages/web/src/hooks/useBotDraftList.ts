import { useLayoutEffect, useRef } from "react";
import { projectChats, type BotDraft, type BotChat } from "../lib/botChats.js";
import type { BotChats } from "./useBotChats.js";

type Saved = { owner: symbol; draft: BotDraft; key: string };

/** Only remember pointers to the client's existing, unsent drafts. A pointer
 * never authorizes reopening a Host Session. Remote clients request a fresh
 * draft and move the local content only when it is safe to do so. */
export function useBotDraftList<T extends BotChats | undefined>(
  bots: T,
  key: string | undefined,
  canMove: (key: string) => boolean,
  hasDraft: (row: NonNullable<BotChat["row"]>) => boolean = (row) => canMove(row.sessionId),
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
        (bots?.activeId !== id && !canMove(old.key))
      )
        records.delete(id);
    }
    if (current && owner && key && !registered.has(current.sessionId)) {
      records.set(current.sessionId, { owner, key, draft: current });
    }
  });
  if (!bots?.enabled || !bots.ready || !bots.hostId || !bots.projectId || !owner) return bots;
  const resumed: BotChat[] = [];
  const claimed = new Set<string>();
  for (const { draft, key: stored, owner: authority } of index.current.values()) {
    if (
      authority !== owner ||
      draft.sessionId === bots.activeId ||
      draft.projectId !== bots.projectId ||
      registered.has(draft.sessionId) ||
      !canMove(stored)
    )
      continue;
    const chat = projectChats({
      catalog: bots.library,
      rows: [],
      projectId: bots.projectId,
      hostId: bots.hostId,
      activeId: draft.sessionId,
      draft,
    }).find((row) => row.active);
    if (!chat || claimed.has(chat.key)) continue;
    if (chat.kind === "direct") {
      const other = bots.chats.find((c) => c.key === chat.key);
      if (other?.active || other?.row) continue;
    }
    claimed.add(chat.key);
    resumed.push({ ...chat, active: false, resumeKey: stored });
  }
  const chats = resumed.length
    ? [...resumed, ...bots.chats.filter((row) => !claimed.has(row.key))]
    : bots.chats;
  return {
    ...bots,
    chats: chats.map((chat) =>
      chat.row && hasDraft(chat.row) ? { ...chat, hasDraft: true } : chat,
    ),
  };
}
