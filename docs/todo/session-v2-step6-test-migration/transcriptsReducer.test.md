# transcriptsReducer.test.ts (removed cases) → v3 migration

Old: six cases removed from `packages/desktop/src/renderer/transcriptsReducer.test.ts`. The reducer stays for quick chat, cloud projects and Mimi; the main chat no longer uses it (history = shared client; local state = `app/mainChatLocal.ts`).

Summary: MIGRATED 0 · COVERED 2 · MECHANISM REMOVED 4 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| removes optimistic pending steer bubbles by steer id | MECHANISM REMOVED | — | `remove_pending_steers` deleted. Queued steers live only in the waiting panel (`queuedInputs`); the confirmed steer is a Host item (hydrateOrder.steer.items). |
| keeps pending steers across hydrate and confirms them without duplication | MECHANISM REMOVED | replacement: packages/session-client/src/client.test.ts "a staged desktop input survives navigation, can only be retried explicitly and merges by identity" | No hydrate of the main chat. |
| keeps a CONFIRMED steer bubble when a lagging snapshot lacks it (no loss) | MECHANISM REMOVED | replacement: migrated/hydrateOrder.steer.items.test.tsx "a steer shows once whether history or live delivery comes first (history first: false)" | A pushed steer stays after a reconcile; no lagging snapshot can replace items. |
| downgrades an idle steer as a normal user message without carrying steerId | MECHANISM REMOVED | — | Renderer-side downgrade; the Host decides whether an input is a steer or a new turn. |
| authoritatively rolls back a failed optimistic goal update without overriding a newer one | COVERED | app/mainChatLocal.test.ts "a failed optimistic edit rolls back only while no newer edit superseded it" | Same `goal_reconcile` contract on the new store. |
| restores a failed optimistic delete only while the projection is still empty | COVERED | same test (second half: failed delete restore / replaced Goal ignored) | |
