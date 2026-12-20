# app/useHostSubscriptions.test.tsx (removed cases and removed assertions) → v3 migration

The hook no longer folds stream events into renderer buckets for the main chat: it keeps routing, busy state and question cards. Removed: 4 `test` call sites (6 cases); assertions about local folding were dropped from 6 kept tests (8 cases with the parametrized one); 4 tests were renamed (hydrate → card store replace) with the same checks.
New: `packages/desktop/src/renderer/messages/session/migrated/useHostSubscriptions.items.test.tsx` (U, 4 tests).

Summary (removed cases + cases that lost assertions): MIGRATED 0 · COVERED 8 · MECHANISM REMOVED 5 · DIFFERS 3.

| old test / assertion | class | new / cited test | note |
|---|---|---|---|
| quit flush commits coalesced events to React before a snapshot reader runs | MECHANISM REMOVED | — | Quit flush of the renderer transcript; nothing is persisted. |
| changed files remain visible with diagnostics only on live delivery (live) | DIFFERS | U: the turn's changed files show once from the Host snapshot (live); U: DIFFERS: an Edit without a Host turn snapshot shows no changed-files card | Old: the renderer derived a files card from the Edit arguments (no `turn_diff` in the input) and logged `changed_files.renderer.aggregated` on live delivery. Observed: the card comes only from the Host's `turn_diff` (one card, +1/−1, same on live/cold/reconnect and on re-delivery); the same input without `turn_diff` shows no card; no renderer diagnostic. |
| … (cold) | DIFFERS | U: … (cold); U: DIFFERS … | Same. |
| … (reconnect) | DIFFERS | U: … (reconnect); U: DIFFERS … | Same. |
| live completion remains immediate while recovery preserves exact coalesced sequences | MECHANISM REMOVED | — | Recovery of coalesced raw sequences into a hydrating bucket. Busy release on terminal: kept test "late stopped-run %s preserves successor busy". Reply text across reconnect: migrated/useTranscriptBuckets.items "a long streaming reply continues across a reconnect and a resync without a duplicate". |
| runtime replacement preserves second-turn output, tools and terminal busy state | MECHANISM REMOVED | — | Renderer folding of the external-runtime restart fixture (`main/__fixtures__/external-runtime-stream-restart.mjs`). The Host journal now owns that output; no renderer test re-checks journal continuity across an external-runtime restart (open). |
| late stopped-run turn_complete preserves successor busy (… and commits current output before idle) | COVERED | same test, renamed | Busy part kept. The "output committed before idle" part is MECHANISM REMOVED (no local output). |
| late stopped-run error preserves successor busy (…) | COVERED | same test, renamed | Same. |
| a fast phone follow-up remains visible and idle when its announcement arrives last | COVERED | kept as "a fast phone follow-up stays idle when its announcement arrives last"; visibility: migrated/useTranscriptBuckets.items "live output that races the first page is shown exactly once (…)" | The reply is the Session's own history. |
| reveals a new Session immediately … (assertion: a local `user_message` for the delegated prompt) | COVERED | kept test (now `actions` empty); display: migrated/petNoticeExternal.items "a host message's run is shown under Mimi's announced message, live as published" | |
| preserves a delegated run that starts and finishes before its sidebar placement resolves (assertion: local user_message + stream_batch) | MECHANISM REMOVED | — | Buffered local fold of the delegated run; busy/placement checks kept. |
| retains startup and completion when the unbound event buffer reaches its limit (assertion: stream_batch with the 2 046-char text) | MECHANISM REMOVED | — | Same; busy release kept. |
| durable hydration restores an earlier pending native question in its original session | COVERED | renamed "a replaced card store gets back an earlier pending native question in its original session" | Same checks; `hydrate` replaces the card store instead of `hydrate_history`. |
| a native resolution on another device wins over hydration and an older pending snapshot | COVERED | renamed "… wins over a replaced card store and an older pending snapshot" | |
| a timeout still retires a card hydrated after the pending snapshot and resolution | COVERED | renamed "a timeout still retires a card restored after the pending snapshot and resolution" | |
| an explicit Core expiry stays timed out after cached history is rehydrated | COVERED | renamed "an explicit Core expiry stays timed out after its card is restored" | |
