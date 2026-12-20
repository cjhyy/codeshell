# MessageStream.context-tail-selection.test.tsx → v3 migration

Old: `packages/desktop/src/renderer/MessageStream.context-tail-selection.test.tsx` + `.fixture.tsx` (1 `test.each`, 8 cases). Each case spawned a child that wrote a raw `transcript.jsonl`, read a page with `getSessionTranscriptPage`, folded it with `foldTranscript`, rendered `MessageStream` with `contextSelectionRequest`, clicked the turn buttons and captured the `forkSession` payload (event-id range of the chosen turns).
New: `packages/desktop/src/renderer/messages/session/migrated/contextTailSelection.items.test.tsx` (1 test).

What the new path does: the main chat renders `ChatView` with `sessionFeed` (SessionMessages over the shared client). ChatView hands `contextSelectionRequest` only to `MessageStream`, which is not rendered when `sessionFeed` is set. The top-bar "select context" button (App `contextSelectionAvailable`) is still shown, but the request opens nothing: no turn buttons, no merge action, no raw-event read, no fork. The plan (§7, "选中若干轮创建新会话时，界面按轮选择，由已授权的宿主命令核实源会话和真实事件范围") has no implementation yet.

Summary: MIGRATED 0 · COVERED 0 · MECHANISM REMOVED 0 · DIFFERS 8.

N = `contextTailSelection.items.test.tsx` › "DIFFERS: the v3 main chat offers no turn selection; a selection request reads nothing".

| old case | class | new / cited test | note |
|---|---|---|---|
| tail (history page cut, only the recent turn visible, select it → range recent-user..recent-boundary) | DIFFERS | N | Old: one selectable turn, fork payload with the recent range. Observed: no selectable turn and no fork. |
| normal (two turns, select both → old-user..recent-boundary) | DIFFERS | N | Same. |
| steer (selection includes the steer continuation, range to steer-boundary) | DIFFERS | N | Same. |
| duplicate-text (same user text in both turns, still selects the right one) | DIFFERS | N | Same. |
| history-expand (expanding history keeps the selection on the same turn) | DIFFERS | N | Same. |
| modern-client (cached users without sourceEventId mapped by clientMessageId) | DIFFERS | N | Same. |
| unmapped (no identity → buttons blocked, alignment notice, merge disabled) | DIFFERS | N | Old: an explicit "对齐" notice and a disabled merge. Observed: nothing at all is shown. |
| ambiguous-client (reused clientMessageId → blocked) | DIFFERS | N | Same as unmapped. |
