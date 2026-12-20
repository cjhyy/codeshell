# contextSelection.test.ts (removed cases) → v3 migration

Old: three `it` cases removed from `packages/desktop/src/renderer/contextSelection.test.ts` with `handoffSummaryFromTurn` and `buildExternalRuntimeHandoff`.
New: `packages/desktop/src/renderer/messages/session/migrated/contextSelection.items.test.tsx` (C, 5 tests) against the replacements `readSummary` (app/workbenchInput.ts, reads Host turns/items through the shared client) and `buildItemHandoff` (externalRuntimeRun.ts).

Summary: MIGRATED 1 · COVERED 1 · MECHANISM REMOVED 0 · DIFFERS 1 (the first case is partly unchanged and partly different; counted as DIFFERS).

| old test | class | new / cited test | note |
|---|---|---|---|
| reads the handoff summary only from the completed turn that was asked for it | DIFFERS | C: the last finished reply of the asked turn is the summary; a later turn is not part of it · C: a stopped turn has no summary · C: a completed asked turn without a reply is pending · C: DIFFERS: an unknown request or a turn still writing reads as failed, not pending | Same: last finished reply of that turn, trimmed; later turn ignored; stopped → failed. Different: unknown request id and a still-writing turn were `pending`, now `failed` (App then stops quietly instead of toasting "summary missing"). A completed turn with no reply is `pending`. |
| excludes this submission's echo or replay while preserving distinct same-text history | MIGRATED | C: the input being sent is left out of its handoff; same-text history and notices stay | Also externalRuntimeHandoff.test.ts "the input being sent is not echoed back in its own handoff". |
| hands a forwarded session's summary to the external runtime ahead of the tail | COVERED | externalRuntimeHandoff.test.ts "a forwarded summary comes ahead of the tail and is never trimmed away" | |
