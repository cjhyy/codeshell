# transcriptsReducer.test.ts → v3 migration

Old: `packages/desktop/src/renderer/transcriptsReducer.test.ts`. Six cases were removed when the main chat moved to the shared client (first table). The quick-chat batch then deleted `transcriptsReducer.ts` and the rest of the file (second table): quick chat reads its own Session through v3 (`app/useQuickChatFeed.tsx`), cloud reads the Hub v3 path, and question cards live in `app/mainChatLocal.ts`.

Summary: MIGRATED 0 · COVERED 2 · MECHANISM REMOVED 4 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| removes optimistic pending steer bubbles by steer id | MECHANISM REMOVED | — | `remove_pending_steers` deleted. Queued steers live only in the waiting panel (`queuedInputs`); the confirmed steer is a Host item (hydrateOrder.steer.items). |
| keeps pending steers across hydrate and confirms them without duplication | MECHANISM REMOVED | replacement: packages/session-client/src/client.test.ts "a staged desktop input survives navigation, can only be retried explicitly and merges by identity" | No hydrate of the main chat. |
| keeps a CONFIRMED steer bubble when a lagging snapshot lacks it (no loss) | MECHANISM REMOVED | replacement: migrated/hydrateOrder.steer.items.test.tsx "a steer shows once whether history or live delivery comes first (history first: false)" | A pushed steer stays after a reconcile; no lagging snapshot can replace items. |
| downgrades an idle steer as a normal user message without carrying steerId | MECHANISM REMOVED | — | Renderer-side downgrade; the Host decides whether an input is a steer or a new turn. |
| authoritatively rolls back a failed optimistic goal update without overriding a newer one | COVERED | app/mainChatLocal.test.ts "a failed optimistic edit rolls back only while no newer edit superseded it" | Same `goal_reconcile` contract on the new store. |
| restores a failed optimistic delete only while the projection is still empty | COVERED | same test (second half: failed delete restore / replaced Goal ignored) | |

## Second batch: the file is deleted (quick chat moved to v3)

Summary: MIGRATED 0 · COVERED 11 · MECHANISM REMOVED 4 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| evicts only the requested transcript bucket | COVERED | app/mainChatLocal.test.ts "forget drops the conversation and is a no-op for an unknown one"; migrated/quickChatFeed.items.test.tsx "closing a side chat releases its Session at once and leaves the others live" | `evict` became `forget` (local cards) plus `client.close` (history). |
| advances snapshotSeq after applying a stream batch | MECHANISM REMOVED | — | No renderer snapshot sequence; the client follows the Host watermark (session-client tests). |
| does not move snapshotSeq backwards for an older stream batch | MECHANISM REMOVED | — | Same. |
| renders a host-queued Session message as an ordinary user bubble | COVERED | migrated/types.items.test.tsx and migrated/quickChatFeed.items.test.tsx (user text of each side chat) | `session_user_message` folds into a userMessage item in core. |
| deduplicates a replayed panel input by client message id | COVERED | packages/session-client/src/client.test.ts "a staged desktop input survives navigation, can only be retried explicitly and merges by identity" | |
| deduplicates local user messages by clientMessageId | COVERED | same | |
| does NOT duplicate a local message when hydrate already carries its clientMessageId | COVERED | packages/session-client/src/client.test.ts "accepted history before a delayed receipt never duplicates; disconnect only queries receipts" | |
| replays s-mr8uh4ru-style duplicate submits by clientMessageId, not text or steerId | COVERED | same two session-client tests; migrated/hydrateOrder.steer.items.test.tsx "the same steer text in two separate turns stays two messages" | |
| appends a user bubble on steer_injected with no prior optimistic bubble | COVERED | migrated/hydrateOrder.steer.items.test.tsx "a steer adds one labelled user bubble inside the running turn without ending it" | |
| does not duplicate a steer_injected-born bubble when hydrate replays its steerId | COVERED | migrated/hydrateOrder.steer.items.test.tsx "a steer shows once whether history or live delivery comes first" (both orders) | |
| does NOT duplicate a confirmed steer bubble when the snapshot already carries its steerId | COVERED | same | |
| keeps an optimistic revision+1 goal when the old terminal event arrives mid-update | COVERED | app/mainChatLocal.test.ts "goal updates from an older revision are ignored; pause stops the clock" | Goal state is the `goalGet` read plus local optimistic edits, fenced by revision. |
| a limit pause keeps its reason until the Goal is resumed, and is then not paused | COVERED | goalClock.test.ts "a reloaded paused goal shows why it paused" and "the user's own pause is the plain pause, and replaces a stale reason" | The reason comes from the Host's persisted Goal (`adoptPersistedGoalPause`). |
| does not reconcile an old engine lookup into a rebound bucket | MECHANISM REMOVED | — | No engine/epoch fence on the local store: one bucket = one Session id; a stale Goal read is fenced by goalId/revision (mainChatLocal "a failed optimistic edit rolls back only while no newer edit superseded it"). |
| preserves a journal completion through a batch and hydration; corrupt provenance keeps the result | MECHANISM REMOVED | migrated/externalFileTargets.items.test.tsx "DIFFERS: completion provenance (missing / linked worktree) is not carried into the item" | Already recorded as DIFFERS in externalFileTargets.test.md; no batch/hydrate exists any more. |
