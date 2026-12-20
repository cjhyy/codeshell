# pendingApprovalRecovery.test.ts (removed cases) → v3 migration

Old: six cases removed from `packages/desktop/src/renderer/pendingApprovalRecovery.test.ts`: a pending question card from the approval channel merged with a hydrated history (`hydrate_begin`/`hydrate_history`, `mergeHistoryIntoLive`).
On v3 the main chat keeps live question cards in `app/mainChatLocal.ts` (never replaced by history); the Session's own question items come from the Host journal and are read-only history; App shows a live card only while `feed.actionable("question", requestId)`.

Summary: MIGRATED 0 · COVERED 4 · MECHANISM REMOVED 2 · DIFFERS 0.

| old test | class | new / cited test | note |
|---|---|---|---|
| pending snapshot and answered cache remain one answered card (history first: false) | COVERED | app/mainChatLocal.test.ts "a replayed pending question keeps one card and never reopens its answer" | Pending replay after an answer: one card, still answered. |
| pending snapshot and answered cache remain one answered card (history first: true) | COVERED | same; messages/session/SessionMessages.test.tsx "history decisions and question answers stay read only on repeated journal delivery" | History no longer writes into the card store, so order does not matter. |
| an answer made during history hydration survives a replayed pending question | COVERED | app/mainChatLocal.test.ts "a replayed pending question keeps one card and never reopens its answer" | |
| a background question restored before hydration is not duplicated by its persisted card | COVERED | app/mainChatLocal.test.ts "a republished question moves only its deadline" (same request twice → one card); useHostSubscriptions.test.tsx "a replaced card store gets back an earlier pending native question in its original session" | |
| question history merging keeps an existing answer and is idempotent (live answered: false) | MECHANISM REMOVED | — | `mergeHistoryIntoLive` deleted. |
| question history merging keeps an existing answer and is idempotent (live answered: true) | MECHANISM REMOVED | — | Same. |
