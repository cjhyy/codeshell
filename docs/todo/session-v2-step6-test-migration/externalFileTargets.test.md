# externalFileTargets.test.tsx → v3 fixture→UI

Old: `packages/desktop/src/renderer/messages/externalFileTargets.test.tsx` (reducer `files_changed` card from `background_agent_completed`, `aggregateFileChangeSummary`, `FilesChangedCard` open targets, `UnifiedDiffViewer`).
New: `packages/desktop/src/renderer/messages/session/migrated/externalFileTargets.items.test.tsx` (10 tests, all pass).

TF = `packages/desktop/src/renderer/messages/session/TurnFiles.test.tsx`, NEW = the new file above.

What v3 does (observed): each external completion becomes a `subAgent` item plus a `fileChange` item with `scope: "work"`, `workId`, and the producer's relative paths (`fold-work.ts` `workCompleted`). The completion `cwd` only feeds `turn.stats.changedFiles`; it is not on the item, so the absolute root is neither shown nor passed to review. `changedFilesProvenance` is dropped by the fold. Tool `Edit` items are separate `fileChange` items (`scope: "tool"`), not merged with work cards. There are no file links (`<a>` / openPath); the only action is `onReview({item, path})`, and the workbench does not wire `onReview` yet.

## Summary (23 cases incl. parametrized)

| class | count |
|---|---|
| MIGRATED | 1 |
| COVERED-ELSEWHERE | 9 |
| MECHANISM-REMOVED | 1 |
| DIFFERS | 12 |

## Rows

| old test / case | class | new / cited test | note |
|---|---|---|---|
| real completion reducer preserves two external roots with the same relative file | DIFFERS | NEW "DIFFERS: two external roots with the same relative file stay two rows, but without their root" | two rows kept (same); paths "src/a.ts" instead of "/owned/worktree-*/src/a.ts"; identity only via `workId` |
| real completion does not attribute the parent relative tool to an external cwd | DIFFERS | NEW "DIFFERS: a parent relative edit is not attributed to an external cwd, and neither row shows a root" | not attributed (same); external row lacks absolute root |
| explicit absolute tools dedupe the same external file (markerFirst=false) | DIFFERS | NEW "DIFFERS: an absolute tool edit and the external completion of the same file are not merged (markerFirst=false)" | old: one row count 2; observed: tool item + work card |
| explicit absolute tools dedupe the same external file (markerFirst=true) | DIFFERS | NEW "… (markerFirst=true)" | same |
| completion retains native absolute root and filename spaces: C:\owned\child | DIFFERS | NEW "DIFFERS: completion keeps filename spaces but not the native root: C:\owned\child" | " 文件名 .ts " kept verbatim; root not joined/shown |
| … : \\server\share\child | DIFFERS | NEW same pattern | same |
| … : /owned/child | DIFFERS | NEW same pattern | same |
| two absolute tool snapshots retain separate same-relative Review sections | MIGRATED | NEW "two absolute tool edits of same-relative files keep their own path identities" | two tool items, both absolute paths shown in order |
| external absolute identity preserves the conservative previews of different writers | DIFFERS | NEW "DIFFERS: edits by two writers of one external file stay per-writer, with no merged preview" | old: one row, 2 hunks; observed: one child `fileChange` per agent, no combined preview |
| the separate source icons retain both external targets and the relative parent target | DIFFERS | NEW "DIFFERS: two external roots with the same relative file stay two rows, but without their root" | old: `<a>` links, click/meta/ctrl → open-file event + openPath with absolute targets; observed: no links, review action gets relative path + item |
| actual Review opens two same-relative external snapshots under their own roots | COVERED-ELSEWHERE | TF "review uses original path identities for two same-basename files, never an omission or missing patch" | v3 review entry passes distinct original paths |
| actual Review snapshot click preserves target /owned/child/src/a.ts | COVERED-ELSEWHERE | none needed — test does not use the old fold | only `UnifiedDiffViewer` + `syntheticSnippetDiff`; keep it (move to a diff/ test) when deleting this file |
| … C:/owned/child/src/a.ts | COVERED-ELSEWHERE | same | keep |
| … //server/share/child/src/a.ts | COVERED-ELSEWHERE | same | keep |
| … C:\owned\child\src\a.ts | COVERED-ELSEWHERE | same | keep |
| … \\server\share\child\src\a.ts | COVERED-ELSEWHERE | same | keep |
| … src/legacy.ts | COVERED-ELSEWHERE | same | keep |
| completion reducer validates provenance and aggregator matches exact path with last source winning | DIFFERS | NEW "DIFFERS: completion provenance (missing / linked worktree) is not carried into the item" | provenance dropped by fold |
| known missing card keeps command clicks internal and preserves reference | DIFFERS | NEW same as above | "完成时已不存在" / "子任务目录 …" not shown; no clickable target |
| present linked capture is labeled linked, without claiming it was missing at completion | DIFFERS | NEW same as above | "linked 工作树" not shown |
| browser guard matches core validation on damaged journal inputs | MECHANISM-REMOVED | — | renderer `externalFileProvenance.ts` is used only by `messages-reducer/agentEvents.ts`; core validator remains (used by main `transcript-reader.ts`) |
| file names open only their recorded turn diff, never the file or a completion preview | COVERED-ELSEWHERE | TF "review uses original path identities for two same-basename files, never an omission or missing patch"; TF "omission remains visible beside 0/1 patches with no invented open target" | review only for recorded patches; "Shell"/"2 / 3" labels of the old card not in v3 |
| the card preserves a known capture omission even when every listed path has a patch | COVERED-ELSEWHERE | TF "review uses original path identities for two same-basename files, never an omission or missing patch" | "覆盖不完整" + recorded cwd |
