import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

import type { TranscriptRead } from "./WorkSessionTranscript";

export type WorkRead = RemoteApp["workSessionRead"];
export type OpenQuickChat = RemoteApp["openQuickChat"];
export type PhoneQuickChat = Extract<Awaited<ReturnType<OpenQuickChat>>, { kind: "open" }>;

/** Reuse the phone transcript with the child's own reader. Never pass
 * through the parent's paging, file, draft or item operations. */
export function quickChatRead(parent: WorkRead, chat: PhoneQuickChat): TranscriptRead | undefined {
  const { view, current } = chat;
  if (!current()) return;
  const session = view.state;
  const row = session.session;
  if (!row) return;
  const check = () => {
    if (!current()) throw Error("Quick Chat closed");
  };
  return {
    selection: { phase: "ready", projectId: row.projectId, sessionId: row.sessionId, session },
    draftAuthority: parent.draftAuthority,
    readFile: async () => ({ status: "denied" }),
    retry() {
      if (current()) void view.refresh().catch(() => {});
    },
    async expand(id) {
      check();
      await view.expand(id);
    },
    async collapse(id) {
      check();
      await view.collapse(id);
    },
    async loadLatest() {
      check();
      await view.latest();
    },
    async loadEarlier() {
      check();
      if (view.state.hasOlder) await view.older();
    },
    async readRange(...args) {
      check();
      const result = await view.readRange(...args);
      check();
      return result;
    },
    async readItem(turnId, itemId) {
      check();
      const { data } = await view.readItems({ turnId, itemIds: [itemId] });
      check();
      const item = data.find((value) => value.itemId === itemId);
      if (!item) throw Error("Quick Chat item unavailable");
      return item;
    },
  };
}
