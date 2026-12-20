# composeFileEdits.containment.test.ts → v3 fixture → UI

Old: `packages/desktop/src/renderer/diff/composeFileEdits.containment.test.ts` (4 tests).
New: `packages/desktop/src/renderer/messages/session/migrated/composeFileEdits.items.test.tsx` (2 tests).

The old file ran the real Core Edit leaf on owned files. It then fed the results to `aggregateFileChangeSummary` / `composeFileEdits`, which only the old reducer (`messages-reducer/turnDiff.ts`, `turnEndEvents.ts`) and the old `FilesChangedCard` use. Test 4 built the `files_changed` card through `applyStreamEvent(turn_complete)`. The v3 path never composes Edit snippets into a guessed patch. Each Edit is its own `fileChange{scope:"tool"}` item showing its own arguments, and the only patch shown or sent to Review is the execution capture (`turn_diff` → `fileChange{scope:"turn"}`).

## Summary

| class | count |
|---|---|
| MIGRATED | 2 |
| COVERED-ELSEWHERE | 0 |
| MECHANISM-REMOVED | 2 |
| DIFFERS | 0 |
| total | 4 |

## Rows

| old name | class | new / cited test | note |
|---|---|---|---|
| actual globally unique Core edits yield different files for identical snippet operations | MECHANISM-REMOVED | — | Precondition of the experiment: the same two snippet payloads produce different real files. It only mattered because the old composer inferred a patch from snippets. v3 has no snippet composer, and the migrated Review test checks that the two real captures for identical payloads give different patches. |
| both real file scenarios conservatively retain two previews for identical payloads | MECHANISM-REMOVED | — | Checks the output shape of `aggregateFileChangeSummary`/`composeFileEdits` (two hunks, `count: 2`). Neither is on the v3 path. The guarantee it served is now held by the separate per-Edit items and the capture-only patch. |
| different-location aggregation must preserve the independently added first shared line | MIGRATED | same name | With no capture, the completed turn renders two Edit items with exactly the original payloads, so "shared();" is not lost. No fabricated diff disclosure or Review button appears. |
| actual renderer completion must not hide the first independent Edit in its Review snapshot | MIGRATED | same name | With the real original-to-final capture of each old scenario, Review receives the capture: different-locations contains "+shared();" and "+final();", and same-location-control does not contain "+shared();". The rendered patch matches. Note: when there's no capture, v3 shows no Review card at all; the old path built one from snippets. That is intentional (§13.3: fileChange from turn_diff only). |
