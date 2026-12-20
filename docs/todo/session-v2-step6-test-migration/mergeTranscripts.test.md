# automation/mergeTranscripts.test.ts → v3 migration

Old: `packages/desktop/src/renderer/automation/mergeTranscripts.test.ts` (20 `it` call sites, 24 cases): merging a disk fold with a localStorage/live fold by content signatures.
New: `packages/desktop/src/renderer/messages/session/migrated/mergeTranscripts.items.test.tsx` (T, 4 tests).

On v3 an automation run and a manual follow-up are turns of one Host journal; every row is an id-keyed item, so repeated delivery and reopen cannot add copies. CC = `packages/session-client/src/client.test.ts`, SW = `packages/session-client/src/switch.test.ts`.

Summary: MIGRATED 13 · COVERED 3 · MECHANISM REMOVED 8 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| keeps disk as the canonical base and appends live-only tail | MIGRATED | T: an automation turn and a manual follow-up each show once, in order, across repeated delivery and reopen | |
| does not duplicate turns present in both disk and live (different ids) | MIGRATED | T: same | Every item re-delivered, then a reconcile: each text once, 2 turns. |
| keeps repeated requests and replies in separate turns using clientMessageId | MIGRATED | T: the same request repeated in two turns stays two turns with their own replies | |
| keeps repeated requests and replies in separate turns using steerId | MIGRATED | T: same | A steer is an item inside a turn; turn separation comes from the Host turn id. |
| matches a persisted user intent even when the host enriched its text | COVERED | migrated/useTranscriptBuckets.items.test.tsx "a staged input not yet in history shows after the history, then merges with its real row"; CC "accepted history before a delayed receipt never duplicates; disconnect only queries receipts" | Matching is by input id, never by text. |
| dedupes tool messages by name + args, not id | MIGRATED | T: a tool whose arguments change keeps one row with the latest arguments | Dedup is by item id. |
| falls back to live when disk is empty | MECHANISM REMOVED | replacement: CC "loading, unpublished, first publication, empty and failure are distinct" | No second source to fall back to. |
| keeps the highest snapshotSeq even when one side has no messages | MECHANISM REMOVED | replacement: CC "bind before subscribe, no checkpoint on reply or partial frame, resume with opaque cursor" | Cursor = client watermark. |
| uses the live cursor after a Main restart for full or empty message histories | MECHANISM REMOVED | replacement: CC "expired changes cursor restarts from the last barrier, reset and stream change reopen" | Epoch/seq pair replaced by incarnation + watermark. |
| does not attach an unscoped disk sequence to the live epoch … | MECHANISM REMOVED | replacement: SW "a verified history reset reopens without presenting retired watermarks" | |
| preserves the disk pair when only disk has a known epoch … | MECHANISM REMOVED | replacement: same as above | |
| advances monotonically within the same known epoch … | MECHANISM REMOVED | replacement: CC "bind before subscribe, …" | |
| uses disk alone when live is empty | MECHANISM REMOVED | — | One source. |
| does not double when disk and live fully overlap | MIGRATED | T: an automation turn and a manual follow-up each show once, … | |
| dedupes files_changed cards by content, not id (no accumulation on re-open) | MIGRATED | T: files, compaction and goal rows do not accumulate across reopen; distinct rounds and waits stay | Re-delivery + 3 reconciles: 1 files card. |
| dedupes context_boundary cards by content, not id | MIGRATED | T: same | 1 `contextCompaction` row. |
| dedupes goal_progress markers by content, not id (no accumulation per re-open) | MIGRATED | T: same | 4 goal rows stay 4. |
| keeps genuinely different goal_progress rounds | MIGRATED | T: same | Rounds 1 and 2 ("缺测试", "缺类型") each once. |
| keeps a new background wait whose text matches an older one | MIGRATED | T: same | Two waits of round 1 (sinceMs 1000 / 5000) stay two rows. |
| keeps a genuinely different files_changed card (different files) | COVERED | messages/session/SessionMessages.test.tsx "a per-file snapshot preserves two separate patches and passes the actual item to review" | |
| drops live-only messages that fall inside a disk-covered turn (no orphan tail) | COVERED | migrated/types.items.test.tsx "child events stay on their own cards after the parent starts a tool"; core item-fold/fold.test.ts "a sub-agent's work stays under it in the turn that started it" | Every item has a turn id; there is no tail to leak into. |
| still appends a genuine live continuation after a disk-covered turn | MIGRATED | T: an automation turn and a manual follow-up each show once, … | Follow-up appended live after the briefing turn. |
| does not emit the same stable id twice when a tool's args drift between disk and live | MIGRATED | T: a tool whose arguments change keeps one row with the latest arguments | |
| preserves session metadata from disk, falling back to live | MECHANISM REMOVED | — | Session row comes from the Host; context usage from `session/status` (89f195075). |
