# automation/hydration-turn-timing.test.ts → v3 migration

Old: `packages/desktop/src/renderer/automation/hydration-turn-timing.test.ts` (8 `test` call sites, 17 cases): which `turnTiming` survives `chooseHydrateBase` / `mergeHistoryIntoLive` / `mergeTranscripts`.
New: `packages/desktop/src/renderer/messages/session/migrated/hydrationTurnTiming.items.test.tsx` (H, 4 tests).

On v3 the turn row carries the Host's status and timing (`durationMs`, `completedAt`); a stale turn notice cannot move a completed turn back (the client keeps the newest `updatedOrdinal`). There is nothing to merge.

Summary: MIGRATED 14 · COVERED 0 · MECHANISM REMOVED 3 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| chooseHydrateBase retains terminal timing by clientMessageId with same UI id: false | MIGRATED | H: the completed turn's timing is shown on open and survives a reconcile; H: a live completion fills the terminal timing of a turn first opened while running | Terminal on disk ↔ open; terminal on live ↔ live completion. One user row, "已处理 12s". |
| chooseHydrateBase … clientMessageId, same UI id: true | MIGRATED | H: same two tests | |
| chooseHydrateBase … steerId, same UI id: false | MIGRATED | H: same two tests | Identity key is irrelevant on v3 (turn id). |
| chooseHydrateBase … steerId, same UI id: true | MIGRATED | H: same two tests | |
| mergeHistoryIntoLive … clientMessageId, same UI id: false | MIGRATED | H: same two tests | |
| mergeHistoryIntoLive … clientMessageId, same UI id: true | MIGRATED | H: same two tests | |
| mergeHistoryIntoLive … steerId, same UI id: false | MIGRATED | H: same two tests | |
| mergeHistoryIntoLive … steerId, same UI id: true | MIGRATED | H: same two tests | |
| a unique intent fills missing terminal fields without replacing canonical values | MECHANISM REMOVED | — | Field-by-field merge of two timings; one source. |
| ambiguous user intent evidence never transfers timing between projections | MECHANISM REMOVED | — | Two projections no longer exist. |
| matching text or a conflicting steer alias cannot donate another intent's terminal | MIGRATED | H: a newer run is its own turn with its own timing; the earlier run keeps its terminal | Same text "question" in both turns; the new turn is `inProgress`, the old keeps 12s. |
| chooseHydrateBase selects a whole run by journal cursor when start times conflict | MIGRATED | H: a newer run is its own turn with its own timing; … | |
| mergeHistoryIntoLive selects a whole run by journal cursor when start times conflict | MIGRATED | H: same | |
| chooseHydrateBase never reopens the same completed run from a newer started-only cache | MIGRATED | H: a stale started-only turn row cannot reopen the completed turn | A `turn/started` notice with the earlier in-progress row leaves the turn completed with 12s. |
| mergeHistoryIntoLive never reopens the same completed run from a newer started-only cache | MIGRATED | H: same | |
| different run starts use the hydrate projection when no comparable prefix is available | MECHANISM REMOVED | — | Choice between projections. |
| same-epoch snapshot progress selects the whole newer run without comparing restart counters | MIGRATED | H: a newer run is its own turn with its own timing; … | Epoch/seq replaced by Host turn ids and watermark. |
