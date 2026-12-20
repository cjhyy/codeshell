# transcriptHydration.prefix.test.ts → v3 migration

Old: `packages/desktop/src/renderer/transcriptHydration.prefix.test.ts` (16 `test` call sites, 31 cases): replaying a cached prefix at every cursor, the retained snapshot and the canonical disk fold into one bucket; Stop markers, questions, compaction and Goal rollbacks across that merge.
New: `packages/desktop/src/renderer/messages/session/migrated/transcriptHydration.items.test.tsx` (P, 16 tests incl. the 11 cut points).

On v3 the first page comes from `sessions/open` and the rest from Host notifications; the Host folds everything. CC = `packages/session-client/src/client.test.ts`, UB = `migrated/useTranscriptBuckets.items.test.tsx`.

Summary: MIGRATED 17 · COVERED 4 · MECHANISM REMOVED 10 · DIFFERS 0 (plus one DIFFERS pin for the old input shape, see the last row).

| old test | class | new / cited test | note |
|---|---|---|---|
| replays cache cursor 0 … 10 before merging newer canonical (11 cases) | MIGRATED | P: a window opened after 0 … 10 journal frames ends with the same turn once the rest arrives (11 cases) | Open after k frames, Host pushes the rest: two user rows ("continue" + steer), one Write tool, "final reply" once, one completed turn. Input changed: the steer carries its own clientMessageId (as the real Engine does); see last row. |
| retains terminal snapshot data when canonical lacks reply | MECHANISM REMOVED | — | Snapshot-vs-canonical precedence; one source. |
| retains terminal snapshot data when canonical lacks input | MECHANISM REMOVED | — | Same. |
| retains terminal snapshot data when canonical lacks all | MECHANISM REMOVED | — | Same. |
| a canonical reply cannot supply a missing stream prefix | MECHANISM REMOVED | replacement: UB "a live delta for text the window has not seen is repaired by one item read"; CC "a summary preview with a real offset gap repairs once and never splices over missing characters" | |
| an old epoch's cached pointer cannot supply the new epoch's missing prefix | MECHANISM REMOVED | replacement: CC "failed reopen after an expired stream cannot offer the previous incarnation" | |
| a local question and answer survive canonical reconciliation around stream events | COVERED | app/mainChatLocal.test.ts "a replayed pending question keeps one card and never reopens its answer" | Question cards are not in the history store. |
| a buffered new intent and matching reply text remain a distinct later turn | MIGRATED | P: a buffered new request with the same reply text is a distinct later turn | Turns run/third, "final reply" twice, one streaming row. |
| a cached question covered by canonical is retained only when answered (false) | MECHANISM REMOVED | replacement: messages/session/SessionMessages.test.tsx "history decisions and question answers stay read only on repeated journal delivery" | No cached cards; App shows a live card only while `feed.actionable("question", id)`. |
| a cached question covered by canonical is retained only when answered (true) | MECHANISM REMOVED | same | |
| an ambiguous durable steer does not fall back to an unrelated matching client id | MIGRATED | P: a steer reusing an earlier turn's input id stays its own message in its own turn | |
| canonical and journal copies of one Stop leave the partial before one detailed marker | COVERED | migrated/types.items.test.tsx "a repeated stop shows one terminal row with reason and elapsed, and the next turn streams" | The renderer's local stop detail no longer exists (turnTiming.items "DIFFERS: Stop has no local seal …"). |
| Stops in different user intents remain separate | MIGRATED | P: Stops in two turns with the same text stay two stop rows; repeated delivery adds none | |
| a guarded local goal rollback cannot overwrite a newer replayed goal | COVERED | app/mainChatLocal.test.ts "a failed optimistic edit rolls back only while no newer edit superseded it" | |
| restoring an answered question keeps an active agent index on its original card | MECHANISM REMOVED | — | `agentMessageIndex`; cards are in mainChatLocal. |
| a cached Stop merges after its partial (partial persisted: false) | MIGRATED | P: Stops in two turns with the same text stay two stop rows; … | Partial precedes 已停止 in each turn. Elapsed comes from the Host `durationMs`, not a saved local value. |
| a cached Stop merges after its partial (partial persisted: true) | MIGRATED | P: same | |
| compaction discards cached decisions but retains current journal decisions (false) | MECHANISM REMOVED | — | Cached decisions; compaction row count is checked in mergeTranscripts.items "files, compaction and goal rows do not accumulate across reopen; …". |
| compaction discards cached decisions but retains current journal decisions (true) | MECHANISM REMOVED | same | |
| an older cache containing two copies of a Stop is repaired once and stays idempotent | COVERED | migrated/types.items.test.tsx "a repeated stop shows one terminal row with reason and elapsed, and the next turn streams" | |
| contradictory repeated user identities do not collapse their Stop markers | MIGRATED | P: Stops of two turns that reuse one client id stay two stop rows | |
| (input variant of the cursor cases) | DIFFERS pin | P: DIFFERS: a steer stamped with its own turn's input id is folded as an echo of that input | Old fixture stamped every event, the steer too, with the run's clientMessageId and still showed the steer. On v3 the fold treats an equal clientMessageId in the same turn as the same input: the steer text is not shown. Real Engine steers carry their own id (UB real-Engine steer case), so this matters only if some producer stamps steers with the run identity. |
