# snapshotReplay.test.ts (removed cases) → v3 migration

Old: the `selectReplayEvents` describe block (5 cases) removed from `packages/desktop/src/renderer/snapshotReplay.test.ts`: which main-process snapshot events to replay past the applied cursor. `snapshotHasUnfinishedTopLevelTurn` and its tests stay.
On v3 nothing is replayed into a renderer bucket: the client opens at a watermark, subscribes `since` it and reconciles with `sessions/changes`. CC = `packages/session-client/src/client.test.ts`.

Summary: MIGRATED 0 · COVERED 0 · MECHANISM REMOVED 5 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| replays the whole snapshot when nothing has been applied (fresh remount) | MECHANISM REMOVED | replacement: CC "bind before subscribe, no checkpoint on reply or partial frame, resume with opaque cursor" | |
| replays only events past the applied cursor (no duplicates) | MECHANISM REMOVED | replacement: CC "same-tick deliveries at both sides of the subscribe promise keep their order"; migrated/useTranscriptBuckets.items.test.tsx "live output that races the first page is shown exactly once (…)" | |
| replays nothing when already caught up; cursor unchanged | MECHANISM REMOVED | replacement: CC "unchanged polls do not trigger renders or invalidate current authority" | |
| handles an empty snapshot (unknown session) without moving the cursor | MECHANISM REMOVED | replacement: CC "loading, unpublished, first publication, empty and failure are distinct" | |
| advances the cursor to the max replayed seq even if entries arrive unordered | MECHANISM REMOVED | replacement: core item-fold/frame-order.test.ts "the order comes from positions, whatever order the items are received in" | |
