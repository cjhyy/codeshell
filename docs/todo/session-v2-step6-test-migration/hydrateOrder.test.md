# hydrateOrder.test.ts → v3 fixture→UI

Old: `packages/desktop/src/renderer/automation/hydrateOrder.test.ts` (`chooseHydrateBase` / `mergeHistoryIntoLive`: merging disk history into a live reducer bucket).
New: `packages/desktop/src/renderer/messages/session/migrated/hydrateOrder.items.test.tsx` (3 tests, all pass).

In v3 there is no disk-vs-live merge: `sessions/open` returns the Host projection, live updates are id-keyed item notifications, reconnects use `sessions/changes`, and the session-client cache is snapshot + watermark. CC = `packages/session-client/src/client.test.ts`, SW = `packages/session-client/src/switch.test.ts`, NEW = the new file above.

## Summary (8 cases incl. parametrized)

| class | count |
|---|---|
| MIGRATED | 3 |
| COVERED-ELSEWHERE | 0 |
| MECHANISM-REMOVED | 5 |
| DIFFERS | 0 |

## Rows

| old test / case | class | new / cited test | note |
|---|---|---|---|
| chooseHydrateBase › uses disk (merged) when disk has messages — local-only redundant tools don't tail | MECHANISM-REMOVED | replacement: CC "turn and child pages sort by first position and binary id; old summary cannot downgrade detail" | only one source (Host index); no local bucket to dedupe against |
| › falls back to local when disk is empty | MECHANISM-REMOVED | replacement: SW "a verified session row follows the cached history across …"; CC "loading, unpublished, first publication, empty and failure are distinct" | local fallback replaced by the client's cached snapshot + distinct empty/unpublished states |
| mergeHistoryIntoLive › prefers main-call cache counts across legacy snapshots (true) | MECHANISM-REMOVED | — | usage counters on the bucket; v3 usage source is the open decision §14 "第 6 步剩余清单" item 4 (上下文用量) |
| › prefers main-call cache counts across legacy snapshots (false) | MECHANISM-REMOVED | — | same |
| › keeps newer durable turns when the live bucket only contains an old cached turn | MECHANISM-REMOVED | replacement: CC "expired changes cursor restarts from the last barrier, reset and stream change reopen" | stale cache is reconciled by watermark/`changes`, not by text overlap |
| › never truncates unrelated history because a new assistant starts with the same text | MIGRATED | NEW "never truncates earlier history because a new reply starts with the same text" | three turns visible, live reply "好的" streaming separately |
| › deduplicates stable tool ids when an unmatched live message precedes the overlap | MIGRATED | NEW "a stable tool id shows once when a live notice arrives before the repeated tool" | one `call-1` node, same DOM node, notice visible, user first |
| › keeps a streaming message addressable when disk contains its text under a replay id | MIGRATED | NEW "a streaming reply stays one addressable item as its text continues" | `item/agentMessage/delta` continues the same item → one "hello world" |
| › keeps historical usage when session_started has only seeded an empty live bucket | MECHANISM-REMOVED | — | usage on the bucket; pending decision item 4 (see above) |
