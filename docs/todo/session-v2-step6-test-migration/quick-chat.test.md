# Quick chat on v3: changed tests → mapping

The quick-chat batch moved side chats (Codex `/side`) to the shared Session client: each quick chat is an
ordinary hidden Session, read through `client.watch` in `app/useQuickChatFeed.tsx`, and released with
`client.close` when its tab closes. The renderer keeps no quick-chat history: `transcriptsReducer.ts` and the
quick-chat stream coalescer path are gone; question cards live in `app/mainChatLocal.ts` for every bucket.

New test: `packages/desktop/src/renderer/messages/session/migrated/quickChatFeed.items.test.tsx`
(real desktop Session connection, `useQuickChatFeed`, `stageWorkbenchInput`, SessionMessages; only the Host
transport is a stand-in from `test-utils/v3Host.fixture.tsx`).

Summary: MIGRATED 4 · COVERED 1 · MECHANISM REMOVED 4 · DIFFERS 1.

| old test / assertion | class | new / cited test | note |
|---|---|---|---|
| AppQuickChat "routes composer attachments only to the owning quick-chat run": `quickChatProps.messages` contains the `describe this\n[image:…]` bubble | MIGRATED | quickChatFeed.items "a staged side-chat input shows its attachment bubble in its own Session only" | The bubble is the staged optimistic input of that Session; the run/markAttachmentsSent assertions stay in AppQuickChat. |
| AppQuickChat "renders a visible error and clears busy when a quick-chat run is rejected": last message is a local `turn_end` error | DIFFERS | AppQuickChat same test, now asserts the error toast (`ui.toast.error` with "worker unavailable") and busy=false | No local terminal row: the Session's history is the Host's (same rule as the main chat, App-main-chat.test.md). The staged input is marked `unknown`, so a receipt lookup settles it. |
| AppQuickChat "two quick chats and a normal chat isolate drafts; side chats isolate text, tools, busy state, and stop": per-side assistant text and tool names | MIGRATED | quickChatFeed.items "two side chats and the main chat each show only their own text and tools" | Drafts, busy (from `session_started`) and stop stay asserted in AppQuickChat. |
| same test: busy per side chat | MIGRATED | quickChatFeed.items "a side chat's run is busy only in its own bucket until the Host completes the turn" | Busy also follows the Host's turn status for runs started elsewhere. |
| AppQuickChat "closing a quick-chat tab immediately evicts its buffered transcript state" (renamed "…cleans its Session at once and a reused tab id gets a fresh one"): text of the surviving side chat, buffered/late text not revived | MIGRATED | quickChatFeed.items "closing a side chat releases its Session at once and leaves the others live" | Cleanup call, panel removal and fresh Session id for a reused tab stay in AppQuickChat. |
| same test: "orphan-buffer" event inside the 50 ms coalescer window | MECHANISM REMOVED | — | No renderer coalescer for quick chats; Host notifications are applied by the client. |
| useHostSubscriptions.test "preserves a delegated run…" / "retains startup and completion when the unbound event buffer reaches its limit": `coalescersRef…flush()` | MECHANISM REMOVED | same tests (the `actions` = [] assertions remain) | The flush call is gone; the tests still prove no local projection is dispatched. |
| useSessionHistorySync.test "deleting the active engine clears all aliases…": coalescer `discard` before `forget`, coalescer/seq maps cleared | MECHANISM REMOVED | same test now asserts `forget` for each deleted bucket and none for the kept one | No coalescer or applied-seq maps exist. |
| useRunController.launch.test "run promise settlement preserves the current launch" (terminal-before-stop / stream-error / remote-abort / next-reject): stream events dispatched into the old reducer | MECHANISM REMOVED | same tests; busy/toast/`turn_end` assertions unchanged | The dispatches fed a store nothing reads; `actions` now records main-chat local actions. |
| main/external-runtime-question-consistency.test (round trip, long UI cross-check): card store folded with live stream events | COVERED | same tests on `mainChatReducer` (cards only); cold side still asserted through `h.projected` | Tool/card de-duplication for live history is the Session item's job (core fold), not the card store's. |

Setup-only changes (no case removed, meaning unchanged): `useHostSubscriptions.test.tsx` (card store = `mainChatReducer` plus a test-only `hydrate` that replaces one bucket's cards; `dispatch`/`transcriptsRef`/coalescer refs removed), `useRunController.{delivery,recovery,profileRoute,approvals,externalGoal,queue}.test.tsx`, `usePanelBuckets.{approvals,subagent}.test.tsx` (`dispatch` → `forgetLocal`), `ChatView.history-attachment.test.tsx`, `tests/helpers/session-v2/reducer-compare.ts` (the legacy side folds with `applyTranscriptStreamEvent` directly; same events, same comparison).
