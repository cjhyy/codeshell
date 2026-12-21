# types.test.ts → v3 read path

Old file: `packages/desktop/src/renderer/types.test.ts` (129 tests, `applyStreamEvent` / `appendUserMessage` / `appendTurnEndMessage` / `removePendingSteerMessages` / `bgCompletionText`).
New file: `packages/desktop/src/renderer/messages/session/migrated/types.items.test.tsx` (39 tests incl. `test.each` cases, all green). Frames go through `redactEventForJournal` → `foldEvent` → real `SessionClient` → `SessionMessages` DOM, via `packages/desktop/scripts/session-items-fixture.ts`.

Abbreviations for cited files:
- **SM** = `packages/desktop/src/renderer/messages/session/SessionMessages.test.tsx`
- **TI** = `packages/desktop/src/renderer/messages/session/ToolImages.test.tsx`
- **TF** = `packages/desktop/src/renderer/messages/session/TurnFiles.test.tsx`
- **MS** = `packages/desktop/src/renderer/messages/session/ModelStop.test.tsx`
- **NEW** = `packages/desktop/src/renderer/messages/session/migrated/types.items.test.tsx`
- core fold tests: `packages/core/src/session/item-fold/*.test.ts`

## Count summary

| class | count |
|---|---|
| MIGRATED | 40 |
| COVERED-ELSEWHERE | 43 |
| MECHANISM-REMOVED | 26 |
| DIFFERS | 15 |
| RETAIN (not on the read path; must move with `bgCompletionText`, not be deleted) | 5 |
| **total** | **129** |

RETAIN is an extra class: those five tests only call `bgCompletionText`, the OS-toast line builder used by `app/useHostSubscriptions.ts:304`. It lives in `messages-reducer/agentEvents.ts` and is re-exported from `types.ts`, but it is not part of the stream fold. Deleting `messages-reducer/` without relocating it (and these tests) would lose the toast wording. The chat-side equivalents are covered by SM `background completion preserves structured outcome %j`.

## DIFFERS: frames, old expectation, observed new behaviour

All observed through the fixture → `SessionMessages` (probe runs, not committed), except D2/D3 which are by code reading (no renderer consumer exists yet).

| # | frames (after `user("u")`) | old expectation | observed v3 |
|---|---|---|---|
| D1 | `tool("slow")`, `tool("fast")`, `{type:"tool_execution_settled", toolCallId:"fast", outcome:"completed", elapsedMs:2, settledAt:10}` | fast card `succeeded`, `durationMs 2` before its result arrives | both cards stay `进行中` until `tool_result`; `tool_execution_settled` is in the fold's `IGNORED` set (`fold.ts:39-48`) |
| D2 | known context 123456, then `usage_update{promptTokens:0,…}`, then `turn_complete{reason:"aborted_streaming"}` | context reading stays 123456 | item fold ignores `usage_update`; the v3 carrier `session/status.context` is set verbatim by `host/src/services/session-live-output.ts:169-173`, so 0 would overwrite it. The ContextRing still reads the old reducer's `state.promptTokens` (`App.tsx:3263`). Code reading only. |
| D3 | `usage_update` without `promptTokens` | context reading kept | same Host code: `promptTokens: undefined` fails the `runtimeStatus` schema (`count` required) → `gap(id)` (resync) rather than "keep". Code reading only. |
| D4 | two `goal_progress{status:"approaching_limit", round:0, turnsRemaining:2}` **without goalId**, then `goal_progress{status:"met", round:3}` | one warning, then pruned by met | both "接近上限" markers stay, even after met. `visibleRows` (`SessionMessages.tsx:380-395`) supersedes only by `[parent, goalId, revision]`. With goalId it works (SM `goal warning supersession…`, NEW `%s prunes the same goal's approaching-limit marker`). `turn-loop.ts:553` passes `config.goal.goalId`, which can be absent for goals that have no id. |
| D5 | `request()`, `tool("main1")`, `result("main1","ok")`, `{type:"tool_summary", summary:"legacy summary"}` (no `toolCallIds`) | summary lands on the latest top-level tool | no summary shown: `fold.ts` uses `toolCallIds ?? []` (the no-id fallback was removed on purpose: summaries are routed by id only) |
| D6 | `request()`, `agent_start A`, `text_delta{agentId:A,"partial"}`, `turn_complete{reason:"model_error"}` | agent stays running (`done:false`); only the text is flushed | agent card `失败`. `turnComplete` settles foreground agents with `failed` on any non-completed end. Deliberate, see core `fold.test.ts` "a foreground sub-agent left open ends with its turn" and `fold-work.test.ts` "ending a child or interrupting its parent seals text and fails only unfinished foreground tools" |
| D7 | `request()`, `delta("main")`, `text_delta{agentId:"ghost","ghost text"}` (no `agent_start`) | event dropped, state unchanged | a new "子代理 · 进行中" card for `ghost` appears; main reply untouched. Deliberate, see core `fold.test.ts` "events of an agent that was never announced still land under one agent item" |
| D8 | `request()`, `delta("half")`, `{type:"error", error:""}` | error clears the streaming pointer (reply no longer live) | reply stays `inProgress` / streaming; the empty error adds nothing. Only `turn_complete` seals it |
| D9 | `user("launch","client-1")`, `done("ok")`, `user("next","client-2")@r2`, then two `background_agent_completed{workKind:"cc", originClientMessageId:"client-1", cwd:"/repo"}` with `changedFiles` `[one.ts, shared.ts]` and `[two.ts, shared.ts]` | one changed-files card on the launching turn; `shared.ts` count 2 | both land on the launching turn (as before) but as **two** separate "任务改动" cards, `shared.ts` listed in each. §13.12 says these are "并进发起它的那一轮的「本轮改动」汇总" |
| D10 | `agent_start A`, `child(request("request"))`, `child(delta("first partial"))`, `child(request("request"))` (same id again), `child(delta(" second partial"))`, `child(tombstone "request")` | both partials revoked (a repeated start must not move the revocation frontier) | card still shows "first partial"; only " second partial" is revoked. The repeated native start reopens the request window (`segments.ts` `startRequest`; the `requestsSeen` dedup in `fold.ts:146-153` applies only to external sources) |
| D11 | `goal_set{goalId:"g",revision:1}`, two `goal_progress{not_met, round:1/2, waitingForUser:"发 rc 还是正式版？"}` | one record for the question; marked closed on reply or later progress | two goal markers, each printing the question; no open/closed state |
| D12 | `goal_set{goalId:"g"}`, two `goal_progress{not_met, openQuestion:"可以推送吗？"}` (round 1, 2) | one record (shown as already asked) | the question is printed on both markers |
| D13 | `request()`, `thinking("halfway")`, `{type:"error", error:"provider exploded"}` | live reasoning row sealed (`done:true`) | reasoning stays `inProgress` ("正在思考…"); the error notice is shown below it |
| D14 | `goal_set{g1}`, `goal_progress{not_met, round:4, waiting:{kind:"background_work", sinceMs:61000, tasks:[DriveAgent…]}}@61000`, `done` @61500, `session_started@r2` @661000 | wait marker stays open (ticking) through the end of the run, then ends at 661000 (`waitEndedAtMs`) with a fixed duration (`GoalProgressView.tsx:89-115`) | marker only prints "等待后台任务 DriveAgent(codex): 修样式". It has no elapsed time and no open/ended state (Item.tsx `Goal`) |
| D15 | same as D14 plus `goal_cleared{g1, revision:1}` | clearing ends the open wait marker at 9000 | marker unchanged; a separate "已清除目标" marker is added. Same missing open/ended state as D14 |

Also seen while probing, but not covered by an old assertion: the v3 `Goal` item has no "再续" extend button for `approaching_limit` (the old `GoalProgressView` had one).

## Per-test mapping

| old test name (exact) | class | new test / cited test | note |
|---|---|---|---|
| tool settlement updates one pending card and leaves its result for canonical delivery | DIFFERS | — | D1. The part where the result shows after `tool_result` holds |
| appends the steered text as a user message in the feed | MIGRATED | NEW: a steer adds one labelled user bubble inside the running turn without ending it | v3 steer also ends the open text segment (§13.3); the turn keeps running |
| confirms an optimistic pending steer bubble instead of appending a duplicate | COVERED-ELSEWHERE | SM: accepted input uses the input id rather than operation id and yields to a single injected echo; session-client `client.test.ts`: lost input reply is checked by key, accepted optimistic row yields to real history | optimistic rows live in SessionClient and are replaced by the real `userMessage` with the same clientMessageId |
| matches a Mimi queued bubble by client message id | COVERED-ELSEWHERE | same two tests as above | workbench path only. Mimi no longer uses the old fold for its current turn (commit 403324877); the Mimi queue matching was not re-verified here |
| drops only matching pending steer bubbles when a queued steer is revoked | MECHANISM-REMOVED | `renderer/queuedInput.test.ts`: removes a queued item by id (steer_injected confirmation); removeById is a no-op when the id is absent | pending steers are no longer messages in the feed; they live in renderer-local `queuedInput` state (§7) |
| appends a turn_end marker with reason + elapsed | MIGRATED | NEW: a repeated stop shows one terminal row with reason and elapsed, and the next turn streams | also SM `one terminal row for %s with no stale live tool` |
| replaces a trailing turn_end instead of stacking (double-stop) | MIGRATED | NEW: a repeated stop shows one terminal row… | second `turn_complete` on a closed turn is ignored by the fold |
| clears streamingAssistantId/streamingThinkingId so the next turn isn't poisoned | MIGRATED | NEW: a repeated stop shows one terminal row… | next turn has exactly one live reply; stopped turn has none |
| does not clear the known context reading on abort-time zero usage | DIFFERS | — | D2 (code reading, ContextRing not on v3 yet) |
| does not clear the known context reading when runtime usage lacks promptTokens | DIFFERS | — | D3 (code reading) |
| approaching_limit marker carries turnsRemaining | MIGRATED | NEW: an approaching-limit marker shows the remaining turns | |
| a second approaching_limit replaces the first (no stacking) | DIFFERS | SM: goal warning supersession respects goal and revision… (goalId case) | D4: holds only when events carry goalId |
| met/exhausted prune the approaching_limit marker (the moment passed) | MIGRATED | NEW: %s prunes the same goal's approaching-limit marker (met, exhausted) | migrated with goalId; id-less variant is D4 |
| not_met does NOT prune the approaching_limit marker (still advancing — B2) | MIGRATED | NEW: not_met keeps the stop-block approaching-limit marker alongside its own round | also SM goal warning supersession… |
| a question's recorded outcome stays on its tool card for later redraws | COVERED-ELSEWHERE | SM: history decisions and question answers stay read only on repeated journal delivery | shows 已回答 + recorded answer. v3 needs a declared `question` presentation (core `fold-work.test.ts` "tool presentation comes from declarations and fixed name tables only") |
| keeps live assistant text interleaved with external-runtime tool cards | MIGRATED | NEW: external-runtime command cards stay interleaved with the live text segments | |
| drops a tool-first empty assistant placeholder before live rendering | COVERED-ELSEWHERE | SM: interleaved tools preserve frame order, distinct summaries, grouping and no empty placeholder | |
| preserves host-projected Browser Runtime visibility through the result | COVERED-ELSEWHERE | SM: hidden and withheld tools never reveal opaque bodies, image blocks or range actions; core `fold-work.test.ts`: ui-hidden tools emit no args, results or summary into the projection | v3 publishes no item for a hidden call (old kept a hidden card object) |
| duplicate main-feed tool_use_start does not append a second tool | COVERED-ELSEWHERE | SM: interleaved tools preserve frame order… | `tool("first")` twice → one item |
| tool_result image contentBlocks are surfaced on the ToolMessage | COVERED-ELSEWHERE | TI: 26.20: only expanding a successful tool requests its versioned image once, even if archived | |
| tool_result without image blocks leaves images undefined | COVERED-ELSEWHERE | TI: 26.21: plain text and restricted blocks leave images undefined and trigger no reads | |
| terminal turn seals a tool whose result event was lost | MIGRATED | NEW: a completed turn marks a tool whose result never arrived as unfinished, not running | state `failed` + "未完成"; also SM `one terminal row for %s…` |
| duplicate agent tool_use_start does not append a second toolCall | COVERED-ELSEWHERE | SM: native child cursors survive collapse, with separate sibling and parent tools of the same id | `worker:t` appears once |
| routes top-level summaries by toolCallIds instead of latest tool | COVERED-ELSEWHERE | SM: interleaved tools preserve frame order, distinct summaries… | |
| routes agent summaries to that agent toolCall only | COVERED-ELSEWHERE | SM: native child cursors survive collapse… | child summary on `worker:t` only |
| does not fallback to latest top-level tool when toolCallIds miss | COVERED-ELSEWHERE | SM: interleaved tools preserve frame order… | "wrong detail" never shown |
| preserves legacy no-id summary fallback to the latest top-level tool | DIFFERS | — | D5 |
| keeps child events routed after a main tool removes an empty assistant | MIGRATED | NEW: child events stay on their own cards after the parent starts a tool | |
| a child error preserves the parent stream and is shown on the child terminal card | MIGRATED | NEW: a child error stays on the child card while the parent reasoning and reply keep streaming | one parent reasoning row "working still"; no top-level notice |
| 1. text_delta with agentId does not touch main assistant | COVERED-ELSEWHERE | SM: child tasks, thought, requests and fallback do not create top-level messages | |
| 2. tool_use_start/result with agentId routes to that agent's toolCalls | COVERED-ELSEWHERE | SM: child tasks, thought, requests and fallback…; SM: native child cursors survive collapse… | also exercised in NEW child events stay on their own cards… |
| 2b. agent_end seals a nested tool whose result event was lost | COVERED-ELSEWHERE | SM: agent termination freezes its missing tool, result and timestamps while the parent keeps streaming | "未完成" on the nested tool |
| 3. concurrent agents keep their textBuffers separate | MIGRATED | NEW: interleaved deltas of two agents keep their texts separate | |
| 4. turn_complete flushes textBuffer to text and clears buffer | MIGRATED | NEW: a clean turn end settles a still-running foreground agent and keeps its text | |
| 4b. clean turn_complete sweeps a still-running agent to done (#4 stuck count) | MIGRATED | NEW: a clean turn end settles a still-running foreground agent and keeps its text | |
| 4c. ABNORMAL turn_complete does NOT sweep (only flushes) — turn may resume | DIFFERS | — | D6 (deliberate in the fold) |
| 4d. agent_backgrounded marks the agent backgrounded (still running, not done) | COVERED-ELSEWHERE | SM: child request tombstone retains settled calls, sibling, parent and prior child output, including across background | "后台运行"; also NEW backgrounded agent test |
| 4e. clean turn_complete does NOT sweep a BACKGROUNDED agent to done | MIGRATED | NEW: a backgrounded agent stays running after a clean turn end | |
| 4f. agent_end on a backgrounded agent resolves it to done (clears backgrounded) | COVERED-ELSEWHERE | SM: late %s settles the original native agent after a new user turn [agent_end] | completed, no 后台运行, final text on launching turn |
| 4g. background_agent_completed resolves a backgrounded agent's card to done (not 可能失联) | COVERED-ELSEWHERE | SM: late %s settles the original native agent after a new user turn [background_agent_completed] | also checks the next turn's main text |
| 5. text_delta for unknown agentId is dropped (state unchanged) | DIFFERS | — | D7 (deliberate in the fold) |
| 6a. stream_request_start with agentId does not open a new main assistant | COVERED-ELSEWHERE | SM: child tasks, thought, requests and fallback do not create top-level messages | |
| 6b. top-level stream_request_start opens a main slot even if activeAgents is dirty | MECHANISM-REMOVED | (visible analogue: NEW after an orphaned agent and a clean end, the next turn's text streams into its own reply) | no `activeAgents` map. Text is routed only by the event's own `agentId` (`fold-work.ts` `targetFor`) |
| 6c. orphan cleanup lets the next top-level text stream into a main assistant | MIGRATED | NEW: after an orphaned agent and a clean end, the next turn's text streams into its own reply | |
| 7. 10000 subagent deltas: main assistant reference is stable | MIGRATED | NEW: ten thousand child deltas stay on the card and leave the parent reply alone | node stability under live child updates: SM live child updates and corrections replace equal-length text without remounting parent or sibling |
| 8. subagent thinking_delta is dropped (no thinking message appended) | COVERED-ELSEWHERE | SM: child tasks, thought, requests and fallback do not create top-level messages | no top-level reasoning. v3 shows the child reasoning inside the card instead of dropping it |
| 9. agent_end flushes residual textBuffer | MIGRATED | NEW: agent_end without text keeps the streamed child text as its result | |
| 9b. a second agent_end never overwrites the first terminal state | MIGRATED | NEW: a second agent_end cannot turn a timed-out agent into a success | text-then-text variant: SM agent termination freezes… |
| 10. main-agent text_delta still appends to main assistant (regression) | MIGRATED | NEW: main deltas accumulate into one streaming reply | |
| 11. task_update without agentId updates the global TaskListMessage | COVERED-ELSEWHERE | SM: all 17 public item kinds render from one projected journal, with no tool name dispatch | "子任务" |
| 12. task_update with agentId is dropped (state unchanged) | COVERED-ELSEWHERE | SM: child tasks, thought, requests and fallback do not create top-level messages | not top-level. v3 shows it inside the agent card (old dropped it) |
| sub-agent turn_complete leaves the parent stream and epoch untouched | COVERED-ELSEWHERE | SM: agent termination freezes its missing tool, result and timestamps while the parent keeps streaming | `child(done(...))`; parent still has one streaming reply |
| top-level turn_complete seals every unfinished assistant without replacing doneAt | MIGRATED | NEW: a top-level turn end seals every unfinished reply segment | the doneAt-preservation half is mechanism: `completedAt` is set once when the fold closes the item |
| bumps turnEpoch from 0 to 1 | COVERED-ELSEWHERE | SM: one terminal row for %s with no stale live tool [completed] | a completed turn's process is collapsed (needs a click) |
| bumps turnEpoch on every call | MECHANISM-REMOVED | SM: a background wake follows the completed process… (each turn collapses on its own) | no epoch counter; folding comes from each turn's own status (`Turn.tsx`) |
| does NOT bump turnEpoch on an abnormal turn end (so tool cards stay open) | MIGRATED | [model_error, aborted_streaming] SM: one terminal row for %s…; [prompt_too_long] NEW: a turn ended by prompt_too_long keeps its tool cards visible without a collapsed process | loop of 3 reasons: 2 covered, 1 migrated |
| appends files_changed message when turn had successful Edits | MIGRATED | NEW: a turn snapshot shows the edited file with its added and removed line counts | v3 input is the producer's `turn_diff`. The renderer no longer derives the card from Edit args |
| does not append files_changed when no edits happened | COVERED-ELSEWHERE | SM: zero-net complete diff vanishes, an omitted snapshot remains explicit and separate after steer | no `turn_diff` / empty complete snapshot → no card |
| replaces stale files_changed within same user-turn (multi turn_complete) | COVERED-ELSEWHERE | SM: a per-file snapshot preserves two separate patches and passes the actual item to review | later snapshot replaces the earlier one; one card |
| collapses across an injected user turn — one file, one card (not two) | COVERED-ELSEWHERE | SM: a late turn snapshot updates only its owner after steer and later independent edits; TF: injected run restores the first file, delayed snapshots, unknown and child events leave the new turn intact | steer stays in the same turn, so one card. The net −x/+z diff is computed by the producer's capture (core `turn-files.test.ts`) |
| a tool boundary seals the previous assistant before the next request | COVERED-ELSEWHERE | SM: canonical prose, request boundaries, tool-first reasoning and replay clocks stay in sequence | |
| stream_request_start stamps assistant createdAt | MECHANISM-REMOVED | SM: source clocks use the widest valid span %d %d %d %d | item times come from journal frame timestamps in the fold, not a renderer clock |
| turn_complete stamps assistant doneAt (so elapsed is computable) | COVERED-ELSEWHERE | SM: whole-turn duration %d ms wins over wider timestamps | |
| assistant_message stamps doneAt and does not overwrite an existing one | MECHANISM-REMOVED | — | `completedAt` is written when the fold closes the item; a later `turn_complete` only closes still-open items (`closeScope`) |
| agent_start and agent_end use the replay clock | COVERED-ELSEWHERE | SM: agent termination freezes its missing tool, result and timestamps… | card shows "4s" from frame timestamps 1000→5000 |
| tombstone removes the partial streaming assistant and clears the pointer | COVERED-ELSEWHERE | SM: retry tombstones remove partial prose, thinking and unexecuted calls, never settled siblings | |
| assistant_message appends final text after fallback tombstone deleted the slot | MIGRATED | NEW: a whole message for a tombstoned request replaces the revoked partial text | also core `request-revoke.test.ts`: a whole message of the revoked request after the tombstone is the only answer |
| assistant_message overwrites accumulated streaming text with canonical final text | COVERED-ELSEWHERE | SM: canonical prose, request boundaries, tool-first reasoning and replay clocks stay in sequence | "temporary" replaced by "canonical" |
| assistant_message with agentId does not write the main assistant slot | MIGRATED | NEW: a child's whole message never writes into the main streaming reply | the unannounced agent gets an implicit card (see D7) |
| empty error string produces no message | COVERED-ELSEWHERE | SM: no double stop or empty errors and no usage on a turn without measurements | |
| non-empty error still produces a system message | COVERED-ELSEWHERE | SM: all 17 public item kinds render… | "公开错误" notice |
| error always clears streaming ids (regression guard) | DIFFERS | — | D8 |
| each goal_progress event appends one marker message (count = rounds) | MIGRATED | NEW: each goal_progress event is one marker, so not_met markers count the re-prompt rounds | |
| carries the judge gaps through unchanged | COVERED-ELSEWHERE | SM: goal rounds, question detail and transfer stay between the right messages | "未检查" |
| DriveAgent changedFiles stay separate from relative tools with unknown caller cwd | COVERED-ELSEWHERE | SM: late background files stay on the launching turn and separate roots, without replacing the next live reply; core `fold-work.test.ts`: work files join the origin once in either order with turn_diff, without invented line counts | work files are their own "任务改动" card; duplicates are collapsed |
| late DriveAgent completion stays with its launching user turn | COVERED-ELSEWHERE | SM: late background files stay on the launching turn and separate roots… | |
| multiple late DriveAgent completions accumulate on the launching turn | DIFFERS | — | D9 |
| completed → appends a system message with the saved path | MIGRATED | NEW: a background completion without workKind shows its outcome on one card %# [0] | v3 shows a sub-agent card (not a system line) with name and finalText |
| failed → appends a system message with the error | MIGRATED | NEW: a background completion without workKind… [1] | |
| cancelled → appends a neutral cancelled system message, not a failure | MIGRATED | NEW: a background completion without workKind… [2] | chat half only. The `bgCompletionText` toast half is RETAIN |
| terminated shells show their signal without claiming cancellation | RETAIN | chat analogue: SM background completion preserves structured outcome %j [signal TERM] | toast-only (`bgCompletionText`) |
| nonzero shell exits retain the failure and its exit code | RETAIN | chat analogue: SM background completion preserves structured outcome %j [exitCode 7] | toast-only |
| legacy shell failures still include their available error | RETAIN | chat analogue: SM background completion preserves structured outcome %j [old failure] | toast-only |
| long finalText is clipped to a one-line preview (#2 flood) | RETAIN | chat analogue: SM background agents expose live status by work id, then a UTF-8 bounded preview, never a linked transcript read | toast-only. The chat preview is 2 KiB UTF-8 + line-clamp, not 200 chars |
| short finalText is shown in full (no needless ellipsis) | RETAIN | — | toast-only exact string |
| goal_set establishes the active goal at round 0 | MECHANISM-REMOVED | core `protocol/server.goalget.test.ts`: returns the persisted goal objective…; carries the goal's persisted rounds and goal time, only for the same goal | Goal bar state is no longer derived from stream events. `useWorkbenchFeed` re-reads Host `agent/goalGet` on each top-level goal item / turn / run-state change. Note: `reconcileGoal` still writes into the old `transcripts` `activeGoal` via `goal_reconcile` |
| goal_set replaces an existing active goal | MECHANISM-REMOVED | same as above | Host goal store is the authority |
| goal_progress(not_met) bumps the round, keeps goal active | MECHANISM-REMOVED | core server.goalget.test: carries the goal's persisted rounds and goal time, only for the same goal | |
| goal_progress(met) clears the active goal | MECHANISM-REMOVED | core server.goalget.test: returns goal:null (not an error) for a session with no active goal; `useWorkbenchFeed.goal.test.tsx`: 11.1 a successful empty Goal read clears the cached Goal bar after the feed opens | |
| goal_progress(exhausted) clears the active goal | MECHANISM-REMOVED | same as above | |
| goal_cleared wipes the active goal | MECHANISM-REMOVED | same as above | |
| late terminal events for goal A do not clear replacement goal B | MECHANISM-REMOVED | `useWorkbenchFeed.goal.test.tsx`: 11.5 a new stream and its Goal survive the old empty read; 11.7 a late empty read from A cannot clear the newly selected B | there is no event-driven clearing to race any more. Host-side identity guarding was not re-verified here |
| goal_updated edits and pauses in place while preserving progress | MECHANISM-REMOVED | `useWorkbenchFeed.goal.test.tsx`: 11.2 the same canonical Goal keeps its identity and paused bar and control | |
| older or revision-less terminal events cannot clear an edited goal | MECHANISM-REMOVED | `useWorkbenchFeed.goal.test.tsx`: 11.4 an older revision answer cannot replace the newer revision | |
| a completed turn reports the tokens it consumed | MIGRATED | NEW: a completed turn reports its token usage only when it consumed some [usage] | v3 source is `turn_complete.usage` (§13.2); `usage_update` is live-only |
| a turn that consumed nothing adds no summary line | MIGRATED | NEW: a completed turn reports its token usage only when it consumed some [undefined] | |
| fallback tombstone clears its associated thinking and keeps later agent indexes valid | MIGRATED | NEW: a fallback tombstone clears its reasoning and text but keeps a child card started meanwhile | |
| tombstoning an older assistant keeps the current request's thinking | MIGRATED | NEW: tombstoning an older request keeps the current request's live reasoning | |
| tombstone still clears thinking after a tool-first stream removed its empty assistant | MIGRATED | NEW: a tombstone after a tool-first request removes the reasoning and keeps the tool card | |
| subagent fallback revokes only its unexecuted nested tool card | COVERED-ELSEWHERE | SM: child tasks, thought, requests and fallback do not create top-level messages | `worker:pending` removed after `undo("pending")` |
| revokes failed partial text while preserving previous completed child output | COVERED-ELSEWHERE | SM: child request tombstone retains settled calls, sibling, parent and prior child output, including across background | the id-less "legacy prefix" survival is also in NEW unknown, older and foreign tombstones… |
| shows only the replacement before agent_end, then keeps authoritative terminal text | MIGRATED | NEW: a child's replacement shows before agent_end, then the terminal text stays after a late tombstone | |
| revokes only the current request after a background parent's buffer flush | MIGRATED | NEW: a background child's tombstone after the parent completes revokes only its current request | |
| keeps siblings and successful tools while revoking text and unexecuted tools separately | COVERED-ELSEWHERE | SM: child request tombstone retains settled calls, sibling, parent and prior child output, including across background | |
| unknown or older request tombstones and no-id legacy starts do not discard text | MIGRATED | NEW: unknown, older and foreign tombstones and id-less request starts never discard child text | |
| a repeated start for the same request does not move the revocation frontier | DIFFERS | — | D10 |
| a correlated child start preserves main pointers, feed and sibling object identity | COVERED-ELSEWHERE | SM: live child updates and corrections replace equal-length text without remounting parent or sibling; SM: child tasks, thought, requests and fallback do not create top-level messages | |
| retains a later child Write when the agent card precedes the parent tool | MECHANISM-REMOVED | TF: a replayed capture keeps its own clock and scope alongside later child operations and older untracked tools; core `turn-files.test.ts` | the renderer no longer composes the turn diff from Write/Edit args across writers. The turn card is the producer's disk capture (`turn_diff`). Open: no v3 test shows that a child's write appears in the parent turn snapshot (§14 says this cannot be asserted from `toolCallIds`) |
| retains both writers with reversed events and equal or missing timestamps | MECHANISM-REMOVED | same as above | 4 param cases (childFirst × stamp). Ordering by renderer clocks no longer exists |
| keeps both agents' successful writes instead of treating card order as execution order | MECHANISM-REMOVED | same as above | |
| does not cancel opposite edits from different writers without an established total order | MECHANISM-REMOVED | same as above | |
| still composes one agent's sequential writes and ignores an unsuccessful other writer | MECHANISM-REMOVED | same as above | |
| a wait_for_user progress marks the Goal and later progress clears it | MECHANISM-REMOVED | `useWorkbenchFeed.goal.test.tsx` (Goal bar from Host read, incl. `waitingForUser` via `adoptPersistedGoalQuestion`) | Goal bar state, not a chat item |
| a structured question reaches the Goal, and the stream keeps one record per question | DIFFERS | — | D11 for the chat records. The Goal-bar half is MECHANISM-REMOVED like the row above |
| a question the Goal runs beside stays open across markers and moves to the wait when it parks | DIFFERS | — | D12 for the chat records; Goal-bar half MECHANISM-REMOVED |
| the user's reply clears the wait even before any new progress | MECHANISM-REMOVED | — | Goal bar from Host read. Injected inputs never become user items (core `fold.test.ts`: internal inputs stay hidden while genuine runless input, Goal answers and steers keep their owner) |
| a delayed echo of an accepted user message does not answer a newer question | MECHANISM-REMOVED | core `fold.test.ts`: the same user message echoed twice is one item counted once | Goal-bar half removed; echo dedup is covered in the fold |
| an earlier request's thinking is sealed by the next request and stays sealed | MIGRATED | NEW: an earlier request's reasoning is sealed by the next request and stays sealed | |
| answer text and tool calls end the reasoning that preceded them | MIGRATED | NEW: %s after reasoning ends that reasoning (text, tool) | |
| a single-stream runtime that resumes thinking after a tool opens a new row in order | MIGRATED | NEW: reasoning resumed after a tool without a new request opens a new live row after the tool | |
| an error that clears the pointer seals the live thinking row | DIFFERS | — | D13 |
| a background wait stays open until the next run, and the goal clock runs through it | DIFFERS | — | D14 for the wait marker. The goal-clock half is MECHANISM-REMOVED (Host `progress` adopted via `adoptPersistedGoalProgress`) |
| waiting for the user and pausing stop the goal clock | MECHANISM-REMOVED | core server.goalget.test: carries the goal's persisted rounds and goal time, only for the same goal | clock comes from Host accounting |
| restoring goal metadata preserves a user wait until an actual reply starts a new run | MECHANISM-REMOVED | same as above | |
| progress after a pause does not restart the goal clock | MECHANISM-REMOVED | same as above | |
| an older goal with unknown accounting stays unknown through wait and resume | MECHANISM-REMOVED | same as above | |
| clearing the goal ends a still-open wait marker | DIFFERS | — | D15 |
| a refusal adds one provider status on live delivery and replay | COVERED-ELSEWHERE | MS: live process visibility, partial reply and unique provider status on refused | terminal delivered twice → status shown once |
| decision journal replays do not duplicate live cards or take over the active turn | COVERED-ELSEWHERE | SM: history decisions and question answers stay read only on repeated journal delivery; core `fold.test.ts`: approval replay cannot reinstate an expired request or split the current answer | |
