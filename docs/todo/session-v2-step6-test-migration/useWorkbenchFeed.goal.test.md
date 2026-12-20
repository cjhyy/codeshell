# useWorkbenchFeed.goal.test.tsx → v3 migration

Old file: `packages/desktop/src/renderer/app/useWorkbenchFeed.goal.test.tsx` (16 `test` call sites, 25 cases).
New file: `packages/desktop/src/renderer/messages/session/migrated/workbenchGoal.items.test.tsx` (W, 27 tests: the 25 cases + the busy case from useTranscriptBuckets + a Goal-record check).

What the old file really protected: the fencing of the workbench Goal read (`goalGet` via `reconcileGoal` in useWorkbenchFeed) by connection, view, Session and the shown Goal — §7 "桌面工作台单独读取当前 Goal 的控制状态". Its only old-path dependency was the seed: a persisted UI projection (`cachedProjection`, `applyStreamEvent` + transcripts reducer) so that a Goal bar was already shown before the first read. The new file uses the same production stack (desktop Session connection, workbench feed, SessionMessages, GoalBar, transcripts reducer as the bar's store) but starts from an **empty** transcripts map, as after the cache is gone. "A stale empty answer cannot clear X" therefore becomes either the same check after a first successful read shows the Goal, or "a stale answer naming the old Goal is never shown" (replyOf(cachedA) as the stale answer).

Summary: MIGRATED 24 · COVERED-ELSEWHERE 0 · MECHANISM-REMOVED 0 · DIFFERS 1.

| old test | class | new / cited test | note |
|---|---|---|---|
| 11.1 a successful empty Goal read clears the cached Goal bar after the feed opens | DIFFERS | W: 11.1 no Goal bar before the first read; an empty read keeps it absent while the chat keeps its Goal history | Old: the cached Goal bar is shown on open, then cleared by the empty read. Observed: no bar at all until `goalGet` answers (no persisted projection); the chat still shows the Session's goal rows (set, cleared). |
| 11.2 the same canonical Goal keeps its identity and paused bar and control | MIGRATED | W: 11.2 the canonical Goal read restores identity, paused bar and control | |
| 11.3 a pending empty read cannot clear a newer Goal identity (stale-first) | MIGRATED | W: same name (stale-first) | Goal row appears in the chat at once; bar follows the second read. |
| 11.3 a pending empty read cannot clear a newer Goal identity (fresh-first) | MIGRATED | W: same name (fresh-first) | |
| 11.4 a pending empty read cannot clear a newer revision of the same Goal (stale-first) | MIGRATED | W: same name (stale-first) | |
| 11.4 a pending empty read cannot clear a newer revision of the same Goal (fresh-first) | MIGRATED | W: same name (fresh-first) | |
| 11.4 an older revision answer cannot replace the newer revision | MIGRATED | W: same name | |
| 11.5 a new stream and its Goal survive the old empty read | MIGRATED | W: 11.5 a new stream and its Goal survive the old connection's answer | Stale answer names the old Goal; never shown. |
| 11.6 a new stream protects the same Goal identity and revision from an old empty read | MIGRATED | W: same name | Goal shown by a first read; a second read pending over the stream change answers empty and is ignored. |
| 11.7 a late empty read from A cannot clear the newly selected B (B-first) | MIGRATED | W: 11.7 a late answer from A cannot reach the newly selected B (B-first) | A's answer is applied neither to B nor to A. |
| 11.7 a late empty read from A cannot clear the newly selected B (A-first) | MIGRATED | W: same (A-first) | |
| 11.8 a rejected Goal read keeps the cached Goal bar | MIGRATED | W: 11.8 a rejected Goal read keeps the shown Goal bar | Shown by the first read; a second (status change) read is rejected; not retried. |
| 11.9 a failed Goal read keeps the cached Goal bar | MIGRATED | W: 11.9 a failed Goal read keeps the shown Goal bar | |
| reconnect rereads the Goal once (streaming, old answer gap) | MIGRATED | W: same name | Busy marks and files-changed unchanged by the reconnect. |
| reconnect rereads the Goal once (streaming, old answer late) | MIGRATED | W: same name | |
| reconnect rereads the Goal once (streaming, old answer fresh-first) | MIGRATED | W: same name | |
| reconnect rereads the Goal once (completed, old answer gap) | MIGRATED | W: same name | |
| reconnect rereads the Goal once (completed, old answer late) | MIGRATED | W: same name | |
| reconnect rereads the Goal once (completed, old answer fresh-first) | MIGRATED | W: same name | |
| an empty answer on the new connection clears the Goal after a completed turn | MIGRATED | W: same name | Goal shown by the first connection's read, cleared by the new connection's empty read. |
| a failed read on the new connection keeps the Goal and is not retried | MIGRATED | W: same name | |
| two consecutive reconnections read once each and drop old answers in any order | MIGRATED | W: same name | |
| identical notices on one connection do not multiply Goal reads | MIGRATED | W: same name | |
| no Goal read while offline; the new connection reads the selected Session only | MIGRATED | W: same name | |
| a revoked Session ignores its pending Goal read | MIGRATED | W: same name | Pending answer names a Goal; nothing shown. |
