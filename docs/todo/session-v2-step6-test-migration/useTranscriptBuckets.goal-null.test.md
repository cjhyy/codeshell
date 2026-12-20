# useTranscriptBuckets.goal-null.test.tsx → v3 migration

Old file: `packages/desktop/src/renderer/app/useTranscriptBuckets.goal-null.test.tsx` (9 tests).
New files: `packages/desktop/src/renderer/messages/session/migrated/goal-null.items.test.tsx` (G, 9 tests) for the Session's own Goal record (Host-folded `goal` items via SessionClient / SessionMessages), and `workbenchGoal.items.test.tsx` (W) for the separate Goal-bar read (`goalGet`) in the workbench.

The old tests restored a cached Goal projection from localStorage and reconciled it with `goalGet`. On v3 there is no cached projection; the Goal record comes from the journal, and the bar's control state is read separately (§7). Each scenario is checked in both places.

Summary: MIGRATED 9 · COVERED-ELSEWHERE 0 · MECHANISM-REMOVED 0 · DIFFERS 0. (The visible "no bar before the first read" difference is recorded on the workbench file, row 11.1.)

| old test | class | new / cited test | note |
|---|---|---|---|
| successful null clears an old cached Goal after real replay hydration | MIGRATED | G: a Goal the Host cleared is shown as cleared on open; no cached Goal survives · W: 11.1 no Goal bar before the first read; an empty read keeps it absent while the chat keeps its Goal history | Record = newest goal row `cleared`; bar absent after an empty read. |
| the same canonical Goal still restores its identity and pause projection | MIGRATED | G: the Host's Goal keeps its identity, revision and pause on open · W: 11.2 the canonical Goal read restores identity, paused bar and control | goalId/revision/paused from the journal; "已暂停" in the chat; paused bar and toggle. |
| a pending null lookup cannot clear a newer goal identity | MIGRATED | G: a newer Goal identity pushed live becomes the current record at once · W: 11.3 a pending empty read cannot clear a newer Goal identity (stale-first / fresh-first) | |
| a pending null lookup cannot clear a newer revision of the same Goal | MIGRATED | G: a newer revision of the same Goal pushed live becomes the current record at once · W: 11.4 a pending empty read cannot clear a newer revision of the same Goal (both orders) | |
| a different live epoch and its Goal survive the old lookup | MIGRATED | G: a new stream and its own Goal replaces the record; the retired subscription cannot touch it · W: 11.5 a new stream and its Goal survive the old connection's answer | Epoch = v3 incarnation (Host reset). |
| a new epoch protects the same Goal identity and revision from an old null | MIGRATED | G: a new stream with the same Goal identity replaces the record; the retired subscription cannot touch it · W: 11.6 a new stream protects the same Goal identity and revision from an old empty read | |
| a late null from A cannot clear the newly selected B | MIGRATED | G: output for A arriving after B is selected never changes B's Goal · W: 11.7 a late answer from A cannot reach the newly selected B (B-first / A-first) | |
| a rejected Goal metadata reply does not clear the cached projection | MIGRATED | W: 11.8 a rejected Goal read keeps the shown Goal bar · G: a rejected reconcile keeps the Session's Goal rows visible | |
| a failed Goal metadata read does not clear the cached projection | MIGRATED | W: 11.9 a failed Goal read keeps the shown Goal bar · G: a failed reconcile keeps the Session's Goal rows visible | |
