# shell/CommandPalette.availability.test.ts (removed assertion) → v3 migration

| old test / assertion | class | new / cited test | note |
|---|---|---|---|
| cloud conversations never expose commands that mutate a hidden local transcript: `transcript.clear` absent | MECHANISM REMOVED | same test (other commands still checked) | The `transcript.clear` command and the `clearTranscript` action were deleted for every conversation (the history is the Host's), so the assertion has nothing to check. |

Summary: MIGRATED 0 · COVERED 0 · MECHANISM REMOVED 1 · DIFFERS 0.
