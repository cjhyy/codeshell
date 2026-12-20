# app/useTranscriptBuckets.pending-page.test.tsx → v3 migration

Old: `packages/desktop/src/renderer/app/useTranscriptBuckets.pending-page.test.tsx` (1 test).

Summary: MIGRATED 0 · COVERED 0 · MECHANISM REMOVED 1 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| pending cache writes cannot consume earlier-history page budgets | MECHANISM REMOVED | replacement: migrated/useTranscriptBuckets.items.test.tsx "only the newest page is read; 'earlier messages' adds the older turn once, then disappears" and "a live turn arriving while an earlier page loads stays; a double click reads once" | Protected the byte budget of `sessionCatalog.readTranscript` pages against concurrent `writeTranscript`. v3 has no local transcript write; earlier history is paged with `turns/list` cursors, not byte budgets. |
