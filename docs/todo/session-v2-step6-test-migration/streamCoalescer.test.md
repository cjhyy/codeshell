# streamCoalescer.test.ts → v3 migration

Old: `packages/desktop/src/renderer/streamCoalescer.test.ts` (13 cases) for `renderer/streamCoalescer.ts`, the
renderer's 50 ms batching of live stream events before they reached the old transcript fold. Both are deleted:
the main chat (6b46eb88b), quick chats (c3f3f24a2) and cloud projects (84cdb7af6) read through the shared Session
client, which applies the Host's per-item v3 notifications (`turn/*`, `item/*`, `synchronized`) instead of raw
deltas. Its last user, `main/output-journal-recovery.test.ts`, moved to the Host v3 read path in de7feeabc.

Summary: MIGRATED 0 · COVERED 2 · MECHANISM REMOVED 11 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| keeps interrupted and replacement runs separate when late deltas interleave | COVERED | migrated/streamRunOwnership.items.test.tsx "late old completion does not finalize the new assistant, tool, thinking or foreground agent"; migrated/mergeHistoryWindows.items.test.tsx "an interrupted reply stays in its own turn after a later turn and after reopening" | Run separation is the core fold's (items keyed by turn), not a batching rule. |
| preserves identity and tokens while merging deltas in the same run | MECHANISM REMOVED | — | No renderer delta merging; the Host publishes the item's current text. |
| 13. two text_delta for the same agent merge into one flushed event | MECHANISM REMOVED | — | Same. |
| 14. tool_use_args_delta merges by toolCallId via shallow-assign | MECHANISM REMOVED | — | Tool arguments arrive as the tool item's fields. |
| 15. pending text_delta then tool_use_start flush in arrival order | COVERED | migrated/hydrateOrder.items.test.tsx "a stable tool id shows once when a live notice arrives before the repeated tool"; migrated/types.items.test.tsx (external-runtime command cards stay interleaved with the live text segments) | Order is the fold's item order. |
| 15b. turn boundary splits text_delta segments within one batch | MECHANISM REMOVED | — | No batches. |
| 15c. tool boundary keeps later text_delta after the tool_use_start | MECHANISM REMOVED | — | Same; segment order is the fold's. |
| 15d. tool_result boundary splits args deltas for the same toolCallId | MECHANISM REMOVED | — | Same. |
| 16. text_delta for agent A vs agent B do not merge | MECHANISM REMOVED | — | Child text is a child item (migrated/types.items "interleaved deltas of two agents keep their texts separate"). |
| 17. dispose() flushes any pending content synchronously | MECHANISM REMOVED | — | Nothing buffered in the renderer. |
| 17b. discard() drops pending content and cancels its scheduled flush | MECHANISM REMOVED | — | Same; closing a Session is `client.close` (migrated/quickChatFeed.items "closing a side chat releases its Session at once…"). |
| 18. a burst of boundary events in one window flushes as ONE batch | MECHANISM REMOVED | — | Render batching is React's; the client coalesces by `synchronized` barriers. |
| 19. error flushes immediately and on its own | MECHANISM REMOVED | — | Errors are items/turn status from the Host. |
