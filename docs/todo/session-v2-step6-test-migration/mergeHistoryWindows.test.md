# app/mergeHistoryWindows.test.ts → v3 migration

Old: `packages/desktop/src/renderer/app/mergeHistoryWindows.test.ts` (`mergeHistoryWindows`: merge a saved renderer cache window into the canonical disk window; 13 `test` call sites, 16 cases).
New: `packages/desktop/src/renderer/messages/session/migrated/mergeHistoryWindows.items.test.tsx` (M, 5 tests). Harness: `migrated/v3Host.fixture.tsx` (copy of the useTranscriptBuckets.items Host stand-in: real fold, public v3 schemas, SessionClient, SessionMessages).

On v3 there is one source: the Host journal. Interrupted replies are journal items of their turn, so there is no saved window to splice back in and no identity matching between two windows.

Summary: MIGRATED 6 · COVERED 0 · MECHANISM REMOVED 9 · DIFFERS 1.

| old test | class | new / cited test | note |
|---|---|---|---|
| keeps a saved prefix anchored by a durable user intent and preserves the new tail | MECHANISM REMOVED | — | Legacy-only prefix from a local cache. v3 has no renderer cache (§7); older turns come from `turns/list` paging (useTranscriptBuckets.items "only the newest page is read; 'earlier messages' adds the older turn once"). |
| uses timestamp and content for a legacy message without a submit id | MECHANISM REMOVED | — | Timestamp/content matching between windows; no second window. |
| does not guess a prefix from repeated text with different timestamps | MECHANISM REMOVED | — | Same. |
| restores an interior interrupted reply when timing enrichment replaces its user UI object | MIGRATED | M: an interrupted reply stays in its own turn after a later turn and after reopening | Partial reply inside the interrupted turn, later turn intact, the stop row shows the turn's own duration (1s). |
| retains the released app's interrupted reply after a later turn and another restart | MIGRATED | M: same test | Opened twice from fresh clients (= restart): partial once each time. |
| keeps identical adjacent replies in their distinct clientMessageId turns | MIGRATED | M: identical replies in separate turns stay separate | |
| keeps identical adjacent replies in their distinct steerId turns | MIGRATED | M: identical replies in separate turns stay separate | Turns are Host turn ids; steer ids no longer separate turns (a steer is an item inside its turn, see hydrateOrder.steer.items "the same steer text in two separate turns stays two messages"). |
| does not revive a partial reply when canonical contains a final answer | MIGRATED | M: a final answer replaces the streamed partial; no partial is revived | One agentMessage with the final text. |
| restores only the assistant, without reviving cached task or tool cards | MECHANISM REMOVED | — | Cached task/tool cards from a local window; nothing cached. |
| does not infer an interior reply from missing intent identity | MECHANISM REMOVED | — | Identity proof for splicing; no splicing. |
| does not infer an interior reply from different intent identity | MECHANISM REMOVED | — | Same. |
| does not infer an interior reply from duplicate-saved intent identity | MECHANISM REMOVED | — | Same. |
| does not infer an interior reply from duplicate-disk intent identity | MECHANISM REMOVED | — | Same. |
| keeps recovered replies around durable tool anchors and before a stop marker | MIGRATED | M: text around a tool and the stop row keep their order inside the stopped turn | Order: request, "Working", tool, "Tool finished", 已停止; the next turn has no stop row. |
| does not fill history deliberately removed by a canonical compaction boundary | DIFFERS | M: DIFFERS: turns before a compaction stay visible; the compaction is its own row | Old: the canonical window had no pre-compaction reply and the cache could not refill it. Observed: the journal keeps every turn; the pre-compaction reply is shown once and the compaction is one `contextCompaction` row. |
| keeps agent indices aligned after restoring both a prefix and an interior reply | MECHANISM REMOVED | — | `agentMessageIndex` of the renderer state. Child agents are items under their turn (types.items "child events stay on their own cards after the parent starts a tool"). |
