# streamRunOwnership.test.ts → v3 fixture → UI

Old: `packages/desktop/src/renderer/streamRunOwnership.test.ts` (132 cases incl. the 100-case matrix).
New: `packages/desktop/src/renderer/messages/session/migrated/streamRunOwnership.items.test.tsx` (40 tests).

Frames run through `redactEventForJournal` + `foldEvent`, are served by a real `SessionClient` and rendered by `SessionMessages` with every turn process expanded. The old local Stop marker (`appendTurnEndMessage`) has no v3 counterpart: the run's `turn_complete` is the stop. Each "after Stop" case is checked twice, with the terminal before and after the late output. Usage comes only from `turn_complete.usage` (§13.2): `usage_update` frames are fed and must not change the row. Old internals with no v3 counterpart: `isCurrentStreamRunEvent`, `streamingAssistantId`, `streamingThinkingId`, `turnEpoch`, `streamRuns` anchors, and session counters (`singleTurn*`, `cumulative*`, `cacheUsageVersion`).

## Summary

| class | count |
|---|---|
| MIGRATED | 29 |
| COVERED-ELSEWHERE | 100 |
| MECHANISM-REMOVED | 2 |
| DIFFERS | 1 |
| total | 132 |

## Rows

| old name | class | new / cited test | note |
|---|---|---|---|
| stream run ownership > late legacy usage cannot restore mixed auxiliary cache totals | MECHANISM-REMOVED | — | Covers session-level `cacheUsageVersion`/`singleTurn*`/`cumulative*` from `usage_update`. `item-fold` ignores `usage_update`, so there's no v3 source for these counters. The context meter source is still open (§14 step 6 conflict 4). The per-turn row is checked in the next row. |
| stream run ownership > the footer uses whole-run snapshots across model steps without adding them twice | MIGRATED | same name | Each turn shows exactly one row: 3400/2550/120 for a, 42/10 for b. The six step, context and session `usage_update` frames are ignored. The old context reading (`promptTokens` 2100) belongs to conflict 4. |
| stream run ownership > Stop after injected guidance still updates the original run's usage | MIGRATED | same name | The steer is in turn a. The terminal usage 120 is the only row. |
| stream run ownership > stop then immediate resend keeps old usage before the new user, including late updates | MIGRATED | same name, terminal first false/true | Renders "old partial tail retained" as one item in a. b has no row until its own terminal. A late a `usage_update` (108,900) after a's terminal is ignored and the row stays at the terminal's 108,800. Old frames carried usage only in `usage_update`. The v3 frames carry it on the terminal, as the producer does. |
| stream run ownership > late old completion does not finalize the new assistant, tool, thinking or foreground agent | MIGRATED | same name | b's tool, reasoning, subAgent and a later reply stay inProgress/streaming. a's late error renders inside turn a. |
| stream run ownership > a new zero-usage run cannot inherit the previous run's spend | MIGRATED | same name | Also asserted by SessionMessages.test.tsx "no double stop or empty errors and no usage on a turn without measurements". |
| stream run ownership > identity-free legacy terminal events stay with the run until its successor starts | DIFFERS | — (observed, not committed) | Frames have no runId: user a, session_started, usage, user b, turn_complete aborted, stream_request_start legacy-new, text "new legacy reply". Old: b opens a new turn and the runless terminal stays with a. v3 observed: one turn with rows userMessage a, userMessage b, agentMessage "new legacy reply". Runless frames attach to the latest turn (§13.2; core fold.test.ts "events without a run attach to the latest turn, or to a synthetic one"). By design, because all journaled run frames carry runId. |
| stream run ownership > matching client identity cannot make an older run finalize a newer run on the same user | MIGRATED | same name | A continuation run that reuses input-a's clientMessageId stays inProgress/streaming after run-a's terminal. |
| Goal answer mid-run > the next question and round reach the Goal | MIGRATED | "the next question and round reach the Goal (withinRun true)" | The last goal row shows round 49 and "Fill the Box email?". `activeGoal` state is no longer folded; the workbench reads Goal control separately (§7). |
| Goal answer mid-run > the answer stays inside its run, before the run's later output | MIGRATED | same name | One turn. 同意 (labelled 本轮答复) sits between a and "Checked Box.". |
| Goal answer mid-run > the answer closes the question it answered | MECHANISM-REMOVED | — | Covers `activeGoal.openQuestion` cleared by the fold. v3 keeps the earlier goal row as history, and current Goal control comes from the separate Goal read (§7), not the item fold. |
| Goal answer mid-run > an answer recorded before the marker existed still leaves the next question visible | MIGRATED | "the next question and round reach the Goal (withinRun undefined)" | Unmarked answer: still one turn, and the round 49 question is visible. |
| answers within a running Goal > the same stream continues below the answer (client id true) | MIGRATED | same name | Order: a, before, reasoning old, answer (once), reasoning next, "after!", tool t=read, result. One usage row of 42. Nothing streaming after the terminal. |
| answers within a running Goal > the same stream continues below the answer (client id false) | MIGRATED | same name | Same as above, without clientMessageId on the run's frames. |
| answers within a running Goal > the first text after an answer can arrive after Stop (resend false) | MIGRATED | "… (resend false, terminal first false/true)" | Rows a, question, answer, "late reply". Turn interrupted, with one interrupted footer. |
| answers within a running Goal > the first text after an answer can arrive after Stop (resend true) | MIGRATED | "… (resend true, terminal first false/true)" | Same rows, and run-b stays inProgress. |
| answers within a running Goal > a tool splits late Goal text before Stop (late tool false) | MIGRATED | "… (late tool false, terminal first false/true)" | Rows question, answer, checking, tool completed=read, "late reply". b streams "new". |
| answers within a running Goal > a tool splits late Goal text before Stop (late tool true) | MIGRATED | "… (late tool true, terminal first false/true)" | The tool start arrives after resend; the tool completes and reasoning "checked" sits before "late reply". There's no intermediate "cancelled" state in v3; the old intermediate assertion is internal. |
| answers within a running Goal > a delayed native request and its canonical answer stay sealed before Stop (resend false) | MIGRATED | "… (resend false, terminal first false/true)" | Rows question, answer, reasoning checking, "canonical". The "partial" draft is replaced. |
| answers within a running Goal > a delayed native request and its canonical answer stay sealed before Stop (resend true) | MIGRATED | "… (resend true, terminal first false/true)" | Same rows, and b keeps the only streaming reply. |
| answers within a running Goal > a replayed step after the stopped run's terminal stays sealed (resend false) | MIGRATED | same name | The whole message is delivered twice after the terminal: one "canonical", and no "draft". |
| answers within a running Goal > a replayed step after the stopped run's terminal stays sealed (resend true) | MIGRATED | same name | Same as above, and b is streaming. |
| answers within a running Goal > the terminal between a sealed request and its delta retains the canonical slot | MIGRATED | same name | Rows a, "final". Also covered by core late-delivery.test.ts "21.23 …". |
| answers within a running Goal > a late final-only answer after a fallback tombstone stays above Stop | MIGRATED | "… (terminal first false/true)" | Rows a, answer, "final", with one interrupted footer. Also covered by core "21.24 …". |
| answers within a running Goal > old echoes, hidden input and late output cannot take the next turn | MIGRATED | same name | a gets "first tail". b gets only b and "new" (streaming). "private" is never shown. Also covered by core "21.25 …". |
| delivery across the run boundary > {native,external} answers={0,1,2} cut={0..6} {accepted,terminal-first,rejected} resend={false,true} (100 cases) | COVERED-ELSEWHERE | packages/desktop/src/renderer/messages/session/RunBoundaryDelivery.test.tsx, the same 100 names 1:1 (+ "covers the original matrix") | The same matrix goes through redact, fold, SessionClient and expanded SessionMessages, plus an external-item-id variant. Turn status, inputs, replies, reasoning, tools, usage 30, no "private", and no leak into b are asserted per case. Fold checkpoints: core late-delivery.test.ts "each delivery order resumes from any checkpoint and keeps one reply per segment". |
| delivery across the run boundary > a tool opened before an in-run reply can settle after Stop and resend | MIGRATED | same name | Tool read completes with "value" in turn a; b keeps streaming. Also covered by core "21.126 …". |
| marked Goal answer > later output of the same stream lands below the answer and the run keeps its anchor | MIGRATED | same name | Order a, question, 同意, next, after, tool, done. One turn and one usage row; the last goal row shows "Email?". The anchor fields are internal. |
| marked Goal answer > a repeated or hidden delivery neither duplicates the answer nor closes another segment | MIGRATED | same name | One 同意 and a single "after" item. Hidden/policy "private" is not shown. |
| marked Goal answer > late text, reasoning and a tool after Stop stay below the answer (resend false) | MIGRATED | "… (resend false, terminal first false/true)" | Rows a, question, 同意, check, "late reply", tool completed. Turn interrupted. |
| marked Goal answer > late text, reasoning and a tool after Stop stay below the answer (resend true) | MIGRATED | "… (resend true, terminal first false/true)" | Same rows, and b shows "new", streaming. |
| marked Goal answer > a marked answer after an unmarked one keeps the moved anchor and the first owner | MIGRATED | same name | Order a, question, plain answer, second question, 同意, tail. One usage row, rendered after "tail". |
| marked Goal answer > a marked answer for a run that already stopped does not reopen it | MIGRATED | same name | b's reply stays one streaming item, "new reply". Turn a stays interrupted. |
