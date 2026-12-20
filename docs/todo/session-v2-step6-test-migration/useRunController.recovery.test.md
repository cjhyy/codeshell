# app/useRunController.recovery.test.tsx (changed assertions) → v3 migration

| old test | class | new / cited test | note |
|---|---|---|---|
| recovery holds pending launch and steer payloads until explicit fresh-ID confirmation | DIFFERS | same test | Old: a user message that existed only in the cached transcript (not in confirmed history) was offered back as a held recovery input with `manualReviewOnly` and its cached attachments. Observed: there is no cache; `heldRecoveryInputs` is empty and only inputs this window still owns (queued/pending) are held. Staged inputs of the shared client survive navigation and are retried explicitly: packages/session-client/src/client.test.ts "a staged desktop input survives navigation, can only be retried explicitly and merges by identity". |

Summary: MIGRATED 0 · COVERED 0 · MECHANISM REMOVED 0 · DIFFERS 1.
