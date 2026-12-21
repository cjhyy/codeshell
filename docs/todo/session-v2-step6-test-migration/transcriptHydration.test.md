# transcriptHydration.test.ts → v3 migration

Old: `packages/desktop/src/renderer/transcriptHydration.test.ts` (13 tests): `hydrate_begin`/`hydrate_history`/`hydrate_cancel` with coalesced raw tails, snapshot epochs, a 5 MiB recovery overflow and token fencing.
New tests for the visible parts live in `migrated/transcriptHydration.items.test.tsx` (shared with the prefix file); every case here is either covered by existing v3 tests or a removed mechanism. CC = `packages/session-client/src/client.test.ts`, UB = `migrated/useTranscriptBuckets.items.test.tsx`.

Summary: MIGRATED 0 · COVERED 7 · MECHANISM REMOVED 6 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| a coalesced batch spanning the snapshot boundary replays each raw delta once | COVERED | UB "live deltas extend the streaming reply of the open page once, without replaying it"; UB "live output that races the first page is shown exactly once (early/late/after-join)" | Deltas are offset-addressed; the client applies each offset once. |
| a queued coalescer flush after hydration trims only the already replayed prefix | COVERED | UB same two tests | |
| local inputs and approval answers retain order around replayed stream events | COVERED | UB "a staged input not yet in history shows after the history, then merges with its real row"; app/mainChatLocal.test.ts "a replayed pending question keeps one card and never reopens its answer" | Inputs are client-staged, questions live in mainChatLocal; neither is replayed with history. |
| cancelled windows retain raw tails for retry and reject the older completion token | COVERED | UB "an open that settles after switching away cannot show its Session; returning shows it complete"; UB "a failed subscription shows a retry that brings back everything published since" | |
| an incomplete display retains its persistence barrier after cancellation until recovery succeeds | MECHANISM REMOVED | — | Persistence barrier of the renderer cache; nothing is persisted. |
| recovery cannot publish a successful cursor after its bounded journal overflows | MECHANISM REMOVED | replacement: CC "oversized single gap repair fails once without restarting the stream" | |
| a new snapshot epoch can replay low sequence numbers over an older persisted cursor | MECHANISM REMOVED | replacement: CC "expired changes cursor restarts from the last barrier, reset and stream change reopen"; UB "a replaced history shows only the new stream; …" | |
| an old epoch's stream pointer cannot establish the prefix for a new epoch | MECHANISM REMOVED | replacement: CC "failed reopen after an expired stream cannot offer the previous incarnation" | |
| overflow retry uses the original baseline and requires a recoverable prefix | MECHANISM REMOVED | replacement: CC "a summary preview with a real offset gap repairs once and never splices over missing characters" | |
| a guarded local goal rollback cannot replace a newer goal in the replay | COVERED | app/mainChatLocal.test.ts "a failed optimistic edit rolls back only while no newer edit superseded it" | |
| overflow retry cannot jump past missing bytes even with a valid old stream pointer | MECHANISM REMOVED | replacement: CC "a summary preview with a real offset gap repairs once and never splices over missing characters" | |
| local inputs and approval answers survive raw overflow and the retry window | COVERED | CC "a staged desktop input survives navigation, can only be retried explicitly and merges by identity"; app/mainChatLocal.test.ts "a replayed pending question keeps one card and never reopens its answer" | |
| coalescer error and discard boundaries retain only their own raw identities | COVERED | streamCoalescer.test.ts "17b. discard() drops pending content and cancels its scheduled flush"; "19. error flushes immediately and on its own" | The coalescer still exists (useHostSubscriptions); the raw-seq lists only fed the removed hydration. |
