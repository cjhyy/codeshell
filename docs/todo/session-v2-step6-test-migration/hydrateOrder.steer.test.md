# automation/hydrateOrder.steer.test.ts → v3 migration

Old: `packages/desktop/src/renderer/automation/hydrateOrder.steer.test.ts` (10 `test` call sites, 11 cases): aligning a cached/live steer bubble with the disk history by `steerId`/`clientMessageId` in `chooseHydrateBase`, `mergeHistoryIntoLive` and `mergeHistoryWindows`.
New: `packages/desktop/src/renderer/messages/session/migrated/hydrateOrder.steer.items.test.tsx` (S, 5 tests).

On v3 a steer is one Host `userMessage` item (`steer: true`) inside its turn; repeated delivery and reconcile are keyed by item id. There are no aliases between two copies.

Summary: MIGRATED 7 · COVERED 1 · MECHANISM REMOVED 3 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| ordinary chat identified steer joins history (history first: false) | MIGRATED | S: a steer shows once whether history or live delivery comes first (history first: false) | Steer + answer pushed live, re-delivered, reconciled 3× → one steer, one answer, 2 user rows. |
| ordinary chat identified steer joins history (history first: true) | MIGRATED | S: same (history first: true) | |
| ordinary cached steers are aligned before the initial disk and snapshot recovery | MIGRATED | S: same test (both variants) | The cache part is gone; the visible part (one steer after three reopen/reconcile passes) is checked. |
| ordinary hydration applies a retained steer and overlapping live delivery once | MIGRATED | S: a steer followed by a streaming reply continues that reply once | Offset delta continues "partial" → "partial continues" once, steer once. |
| same text in separate steer intents never becomes an alias | MIGRATED | S: the same steer text in two separate turns stays two messages | |
| an existing different client id cannot be overwritten by a shared steer id | MECHANISM REMOVED | — | Alias rewriting between disk and live copies. Ids are Host item ids; see also transcriptHydration.items "a steer reusing an earlier turn's input id stays its own message in its own turn". |
| contradictory durable aliases remain ambiguous even when the last id repeats | MECHANISM REMOVED | — | Same. |
| a paged history without the steer anchor keeps the live input and partial tail | COVERED | migrated/useTranscriptBuckets.items.test.tsx "a live turn arriving while an earlier page loads stays; a double click reads once" | Paging is by turns; a live turn never needs an anchor in the loaded page. |
| aligns repeated durable evidence of one identity without mutating its live source | MECHANISM REMOVED | — | No live source object to mutate. |
| hydration does not rebind a native run through a conflicting client identity | MIGRATED | S: a running turn keeps streaming into its own reply beside an older same-text turn | Live delta lands in the running turn only; the older same-text turn keeps "answer". |
| ambiguous durable user anchors do not claim a native run | MIGRATED | S: same test | The running turn stays `inProgress` and owns its own reply. |
