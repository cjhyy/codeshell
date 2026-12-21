# app/useRunController.externalGoal.test.tsx (removed cases and changed assertions) → v3 migration

The Goal question is no longer cleared locally when a Goal reply is sent, and Stop no longer writes a local `turn_end`.

Summary (removed or changed cases only): MIGRATED 0 · COVERED 4 · MECHANISM REMOVED 0 · DIFFERS 11.

| old test / case | class | new / cited test | note |
|---|---|---|---|
| a failed goal reply restores only the unanswered question of an unstarted current launch (rejected) | DIFFERS | renamed "a failed goal reply leaves the Goal's question shown (rejected)" | Old: the question was cleared on send and restored on failure (clock not restarted). Observed: never cleared locally; still shown after the failure with the same activeMs. |
| … (early-error) | DIFFERS | renamed "… (early-error)" | Same. |
| … (changed-goal) | DIFFERS | — ; app/mainChatLocal.test.ts "a Goal read replaces the question fields only for the Goal it was asked about" | Old: the question stayed cleared when the Goal changed before the failure. Observed: no local clear; the question follows the Goal control read only. |
| … (new-question) | DIFFERS | same citation | Old: the new question from the stream replaced it. Observed: the question fields come only from the Goal read. |
| … (started) | DIFFERS | same citation | Old: once the reply's run started, a later failure left the question cleared. Observed: nothing was cleared. |
| … (newer-launch) | DIFFERS | same citation | Same. |
| Stop keeps the launch live when cancellation is unconfirmed (rejected / rpc-error / not-stopped / invalid), 4 cases: local `turn_end` stopped | DIFFERS | kept test (actions now `[]`); migrated/turnTiming.items "DIFFERS: Stop has no local seal; the run stays live until the Host terminal frame, then freezes" | Old: a local stopped `turn_end` once the launch settled. Observed: no local stop row; the Host writes the interrupted turn. |
| Stop waits for the external Host and only settles the clicked Session after switching: local `turn_end` | DIFFERS | kept test | Same. |
| a queued Goal answer is bound to its question (parked / background / changed / paused), 4 cases | COVERED | kept tests (store swapped to mainChatLocal via `showGoal`) | Same checks; the "background" case no longer needs a separate background store. |
