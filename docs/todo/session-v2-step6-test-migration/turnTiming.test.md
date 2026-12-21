# turnTiming.test.ts → v3 fixture→UI

Old: `packages/desktop/src/renderer/messages/turnTiming.test.ts` (reducer clocks, `appendTurnEndMessage`, `processGroupLabel`, process duration).
New: `packages/desktop/src/renderer/messages/session/migrated/turnTiming.items.test.tsx` (8 tests, all pass).

SM = `packages/desktop/src/renderer/messages/session/SessionMessages.test.tsx`, NEW = the new file above.

## Summary (15 cases incl. parametrized)

| class | count |
|---|---|
| MIGRATED | 7 |
| COVERED-ELSEWHERE | 7 |
| MECHANISM-REMOVED | 0 |
| DIFFERS | 1 |

## Rows

| old test / case | class | new / cited test | note |
|---|---|---|---|
| whole-turn timing › formats elapsed seconds, minutes, hours and days without a synthetic 0s | COVERED-ELSEWHERE | SM "whole-turn duration %d ms wins over wider timestamps" | 0, 999 → "已处理"; 1s…1d 1h 1m 1s match. NaN/Infinity/-1 cannot reach the item (fold `count()` drops them, schema rejects) |
| › a result with a missing historical tool start does not invent decades of execution | MIGRATED | NEW "a result with a missing historical tool start does not invent decades of execution" | tool card "已完成" with no d/h duration |
| › Stop seals unfinished content and freezes the run even before the worker acknowledges it | DIFFERS | NEW "DIFFERS: Stop has no local seal; the run stays live until the Host terminal frame, then freezes" | frames user/request/delta/Read start. Old: local seal before ack (tool cancelled, 5s, stopped). Observed: turn stays inProgress and tool inProgress until `turn_complete aborted_tools`; after it: interrupted, tool not running, no streaming, "5s" terminal row |
| › a local failure seals only its current turn and leaves background agents running | MIGRATED | NEW "a failure seals only its current turn and leaves background agents running" | driven by the Host `turn_complete model_error`, not a local seal; background agent stays inProgress, tool not running, error shown |
| › completed commentary does not finish a turn while its tool is running | COVERED-ELSEWHERE | SM "a live steer and completed commentary keep the process open until the real terminal frame" | |
| › backend completion duration wins over message and tool spans | COVERED-ELSEWHERE | SM "whole-turn duration %d ms wins over wider timestamps" | `durationMs` beats wider `completedAt`/timestamps |
| › journal replay uses source event times without a FoldItem clock | MIGRATED | NEW "journal replay uses the source event times" | 100000→112000 → "已处理 12s" |
| › legacy missing tool stamps do not turn into an epoch-sized duration | MIGRATED | NEW same name | tool stamps 0 → "已处理 8s" |
| › unknown historical duration does not claim 0 seconds | MIGRATED | NEW same name | no timestamps → "已处理" |
| › legacy zero user and assistant stamps do not measure from 1970 | MIGRATED | NEW same name | → "已处理 3s" |
| › an injected wakeup cannot split an unfinished run after completed commentary | COVERED-ELSEWHERE | SM "a live steer and completed commentary keep the process open until the real terminal frame" | |
| › an id-less steer keeps authoritative completion on the original run anchor | MIGRATED | NEW "an id-less steer keeps the authoritative completion on the original run" | one turn, completed, "已处理 8s", steer once |
| process group reconciliation › exposes immutable running/argsLive update with the same tool id | COVERED-ELSEWHERE | SM "turn process and first expanded tool keep their nodes when a second streams in, including equal-length corrections" | args update shown, same node |
| › exposes immutable failed update with the same tool id | COVERED-ELSEWHERE | same | error update shown |
| › exposes immutable new-result update with the same tool id | COVERED-ELSEWHERE | same | result update shown |
