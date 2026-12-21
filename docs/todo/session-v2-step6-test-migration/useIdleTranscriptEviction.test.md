# app/useIdleTranscriptEviction.test.tsx → v3 migration

Old: `packages/desktop/src/renderer/app/useIdleTranscriptEviction.test.tsx` (7 tests): release idle renderer buckets after their snapshot was durably written to the session catalog.
New: `packages/desktop/src/renderer/messages/session/migrated/useIdleTranscriptEviction.items.test.tsx` (E, 2 tests).

On v3 the renderer keeps no persisted bucket. The shared SessionClient keeps a bounded LRU of Session views and reopens an evicted one from the Host (CC = `packages/session-client/src/client.test.ts`).

Summary: MIGRATED 2 · COVERED 0 · MECHANISM REMOVED 4 · DIFFERS 1.

| old test | class | new / cited test | note |
|---|---|---|---|
| waits for durable acknowledgement before keeping ten idle buckets plus the active one | DIFFERS | E: after visiting many Sessions, an early one comes back complete from the Host | Old: ten idle + the active bucket stayed in memory, the rest were released after the write was acknowledged. Observed: after 13 Sessions the first was dropped by the client cache; returning reopens it (2 `sessions/open` for s0) and shows it complete; the newest stays cached (1 open). No write/acknowledgement step exists. Cache bound: CC "LRU and authority invalidation survive late pages, including a directory request in flight". |
| retains busy or queued buckets and an unanswered question | MIGRATED | E: a Session that was running when left shows output published while away on return | Busy part: the running Session shows its later output once on return. Question cards are no longer in the bucket: they live in `mainChatLocal` (only `forget` on delete drops them; app/mainChatLocal.test.ts "forget drops the conversation and is a no-op for an unknown one"). Queued inputs live in `queuedInputs`, untouched by the client cache. |
| also releases acknowledged completed background sessions that were never opened | MECHANISM REMOVED | — | No bucket is created for an unopened Session. |
| retains unhydrated buckets without evidence of a completed durable session | MECHANISM REMOVED | — | Same. |
| keeps the in-memory messages after a persistence failure | MECHANISM REMOVED | — | No persistence write; a failed Host read keeps cached rows (useTranscriptBuckets.items "a failed reconcile of a cached Session keeps its rows visible with a retry and no loop"). |
| does not release a bucket that resumes while its snapshot is being acknowledged | MIGRATED | E: a Session that was running when left shows output published while away on return | The visible risk (losing a resumed stream) is checked: output published while away is shown once on return. |
| the reducer rejects eviction if a stream batch is queued before the eviction action | MECHANISM REMOVED | — | `evict_if_unchanged` reducer action deleted. |
