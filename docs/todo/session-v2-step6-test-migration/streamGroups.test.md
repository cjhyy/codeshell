# streamGroups.test.ts → v3 fixture→UI

Old: `packages/desktop/src/renderer/messages/streamGroups.test.ts` (old `buildStreamItems` / `reconcileStreamItems` grouping over reducer messages).
New: `packages/desktop/src/renderer/messages/session/migrated/streamGroups.items.test.tsx` (27 tests, all pass).

Abbreviations: SM = `packages/desktop/src/renderer/messages/session/SessionMessages.test.tsx`, BA = `packages/desktop/src/renderer/messages/session/BrowserActivity.test.tsx`, NEW = the new file above.

## Summary (66 cases incl. parametrized)

| class | count |
|---|---|
| MIGRATED | 20 |
| COVERED-ELSEWHERE | 33 |
| MECHANISM-REMOVED | 6 |
| DIFFERS | 7 |

Common root cause of all goal/bookkeeping DIFFERS rows: v3 has no special case for `complete_goal` or `UpdateAutomationMemory`; they are ordinary `toolCall` items. With the turn collapsed they are not visible (same as old), but a trailing one adds or joins the process header and is listed after the report on expand. The report itself always stays outside the card (`finalAgentItemId`).

## Rows

| old test / case | class | new / cited test | note |
|---|---|---|---|
| Browser Runtime UI projection › milestones hide routine browser internals but keep navigation and visual evidence | COVERED-ELSEWHERE | BA "18.1 milestones separate routine work from navigation, visual evidence and takeover" | same visible set; scope comes from producer (`uiVisibility`) |
| › hidden removes every browser card while full preserves every call | COVERED-ELSEWHERE | BA "18.2 hidden removes every step, full preserves even a scroll" | |
| › milestones surface failures and NO_PROGRESS while keeping successful internals folded | COVERED-ELSEWHERE | BA "18.3 failure and NO_PROGRESS survive without an outer process" | failure visible as before; container is the browser card, not an outer process card (§7 design, asserted there) |
| interrupted turn › an interrupted-then-continued turn keeps stopped=true | MIGRATED | NEW "an interrupted-then-continued turn renders flat with a stop row; only the next turn folds" | interrupted turn has no fold header, tools inline, "已停止" footer |
| › turn_end stopped at the very tail (last turn) still marks that turn | COVERED-ELSEWHERE | SM "one terminal row for %s with no stale live tool" (aborted_streaming, aborted_tools) | no `data-process`, one `data-terminal` |
| buildStreamItems › keeps forwarded context before the first user message after that message is sent | COVERED-ELSEWHERE | SM "goal rounds, question detail and transfer stay between the right messages" | transfer text index < user text index |
| › wraps the whole turn (lead + middle text + tools) into one process card, but leaves the final summary outside | MIGRATED | NEW "lead-in, mid-run narration and five tools share one process card; the final summary stays outside" | |
| › a trailing bookkeeping tool (UpdateAutomationMemory) does not swallow the report text before it | DIFFERS | NEW "DIFFERS: a trailing bookkeeping tool keeps the report outside, but the tool itself folds behind the header" | frames: WebSearch, WebFetch, report delta, UpdateAutomationMemory, done(report). Old: report and bookkeeping tool both inline. Observed: report inline (same); bookkeeping tool hidden in the collapsed process region, listed after the report on expand |
| › a turn whose ONLY tool is bookkeeping makes no process card | DIFFERS | NEW "DIFFERS: a turn whose only tool is bookkeeping now shows a process header after the report" | old: no process card. Observed: report then one collapsed "已处理" header |
| › a successful trailing goal completion keeps the final report outside the process card | DIFFERS | NEW "DIFFERS: a successful trailing goal completion keeps the report outside but is not hidden inside the card" | report outside (same); old removed `complete_goal` entirely, observed: listed after the report once expanded |
| › a report followed only by goal completion needs no process card | DIFFERS | NEW "DIFFERS: a report followed only by goal completion still gets a process header" | old: `[user, report]` only. Observed: extra collapsed process header containing `complete_goal` |
| › completion metadata after the last goal tool does not hide the report | DIFFERS | NEW "DIFFERS: completion metadata after the goal tool keeps the report visible; the tool is listed on expand" | report visible once and goal "目标已达成" shown (same); `complete_goal` not hidden on expand |
| › a later user turn does not make the previous completion or folded report reappear | MIGRATED | NEW "a later user turn does not make the previous goal completion or folded report reappear" | completion not visible in the collapsed first turn; report shown once |
| › keeps a trailing queued goal completion visible | MIGRATED | NEW "keeps a trailing queued goal completion visible" | v3 has no queued state; same frames as running (inProgress) |
| › keeps a trailing running goal completion visible | MIGRATED | NEW "keeps a trailing running goal completion visible" | |
| › keeps a trailing failed goal completion visible | MIGRATED | NEW "keeps a trailing failed goal completion visible" | result `isError` → failed |
| › keeps a trailing denied goal completion visible | MIGRATED | NEW "keeps a trailing denied goal completion visible" | approval_resolved denied → declined |
| › keeps a trailing cancelled goal completion visible | MIGRATED | NEW "keeps a trailing cancelled goal completion visible" | turn aborted_tools; tool not completed, turn flat |
| › keeps an external goal rejection even when its JSON result has succeeded tool status | MIGRATED | NEW same name | visible after expanding (v3 never hides it) |
| › hides a successful external goal completion JSON result | DIFFERS | NEW "DIFFERS: a successful external goal completion JSON result is not hidden" | old: removed; observed: listed after the report on expand |
| › keeps goal completion when a later assistant continues the turn | MIGRATED | NEW "keeps goal completion when a later assistant continues the turn" | later reply is the last item |
| › keeps goal completion when a later tool continues the turn | MIGRATED | NEW "keeps goal completion when a later tool continues the turn" | |
| › diagnostics and goal continuation after completion remain visible | MIGRATED | NEW same name | notice, model_error terminal, goal not_met, goal waiting, steer continuation |
| › hiding terminal goal completion preserves the source transcript | MECHANISM-REMOVED | — | protected immutability of the reducer array passed to `buildStreamItems`; v3 renders from the client store, `Turn` only slices it; no hiding step exists |
| › inside the outer card, adjacent tools fold into a tool_group but assistant text splits them | MIGRATED | NEW "inside the card, adjacent tools group together and narration splits the groups" | two `operations` disclosures "已处理 2 条命令" |
| › a tools-first live process keeps its identity when its first tool becomes a ToolGroup | MIGRATED | NEW "a tools-first live process keeps its header node when the first tool becomes a group" | same `data-process` DOM node, stays open |
| › a replayed turn keeps its process identity when the lead-in gets new message IDs | COVERED-ELSEWHERE | SM "replacing the leading segment does not replace or open a collapsed process" | lead item replaced by new id, header node unchanged |
| › keeps thinking transparent between adjacent tools | COVERED-ELSEWHERE | SM "interleaved tools preserve frame order, distinct summaries, grouping and no empty placeholder" | tool, tool, reasoning, tool → one operations group |
| › a purely conversational turn (no tools) renders inline, no empty process card | COVERED-ELSEWHERE | SM "no process for conversation, same ids in different turns survive and literal text is never parsed" | |
| › completed assistant message makes the last turn non-live even if the bucket busy flag is stale | MIGRATED | NEW "a completed turn is folded with the whole-turn duration" | stale busy flag no longer exists (liveness = `turn.status`); visible part: folded, "已处理 3s" |
| › an injected user message does NOT fold the prior in-flight live turn | COVERED-ELSEWHERE | SM "a live steer and completed commentary keep the process open until the real terminal frame" | |
| › a consumed mid-turn steer stays in one live group after an intermediate assistant | COVERED-ELSEWHERE | SM "a live steer and completed commentary keep the process open until the real terminal frame" | steer and later commentary visible while open |
| › an injected wakeup after a COMPLETED turn opens a new live segment (not folded) | COVERED-ELSEWHERE | SM "a background wake follows the completed process without a user placeholder or an extra turn for id-less steer" | wake is its own run/turn: prior collapsed, wake open |
| › a real (non-injected) new user turn DOES fold the prior completed turn (regression) | MIGRATED | NEW "a real new user turn folds the prior completed turn while the new one is live" | |
| › an injected user message's text is still present in the stream (not dropped) | COVERED-ELSEWHERE | SM "folded report keeps the confirmed steer and Markdown outside the collapsible process" | steer text exactly once |
| › a mid-turn injected steer bubble is carried as a member of the live group | COVERED-ELSEWHERE | SM "a live steer and completed commentary keep the process open until the real terminal frame" | |
| › marks a turn stopped when it ends with turn_end reason=stopped | COVERED-ELSEWHERE | SM "one terminal row for %s with no stale live tool" | terminal row separate, no process header |
| › a normally-completed turn is not marked stopped | COVERED-ELSEWHERE | SM "one terminal row for %s with no stale live tool" (completed) | process header, no terminal row |
| activity labels › process group label uses the latest concrete action instead of command count or duration | DIFFERS | NEW "DIFFERS: the live process label names the latest tool, but not from its arguments" | old "已搜索 runner.permission" (args parsed). Observed live header "搜索 Grep" (type + summary/toolName; no args parsing by design) |
| › tool group label uses the latest concrete action | MIGRATED | NEW "the tool group label shows the latest concrete command" | wording "已处理 2 条命令 bun test …" instead of "已运行 bun test …" |
| turn process duration › uses the user→assistant span, not the (near-zero) tool span | MIGRATED | NEW "the process duration spans the whole turn, not the near-zero tool span" | "已处理 8s" |
| › falls back to the tool span when no turn timestamps are present | COVERED-ELSEWHERE | SM "source clocks use the widest valid span %d %d %d %d" (0,1000,23000,0 → 22s) | |
| › takes the wider of turn span and tool span | COVERED-ELSEWHERE | SM "source clocks use the widest valid span %d %d %d %d" (6000,1000,23000,7000 → 22s) | |
| reconcileStreamItems › reuses the previous group object when content is unchanged | MECHANISM-REMOVED | (replacement) SM "turn process and first expanded tool keep their nodes when a second streams in, including equal-length corrections" | object reuse for React.memo; v3 keys by item id / fixed "process" key, DOM node identity is the guarantee |
| › returns a fresh group object when the group content changes | COVERED-ELSEWHERE | SM "turn process and first expanded tool keep their nodes when a second streams in, …" | new tool appears in header and group |
| › does NOT reuse a stale group when an inner agent message is updated | COVERED-ELSEWHERE | SM "live child updates and corrections replace equal-length text without remounting parent or sibling" | |
| › exposes a child tool result while the agent is running | MIGRATED | NEW "a child tool result appears while the agent is running" | |
| › exposes a child tool result while the agent is completed | MIGRATED | NEW "a child tool result appears while the agent is completed" | late result after agent_end still settles the child tool as completed |
| › exposes an equal-length replacement of settled child text | COVERED-ELSEWHERE | SM "live child updates and corrections replace equal-length text without remounting parent or sibling" | |
| › reuses a group containing an unchanged live child | MECHANISM-REMOVED | (replacement) SM "live child updates and corrections …" node identity asserts | memo reuse only |
| › reuses a group containing an unchanged settled child | MECHANISM-REMOVED | same | memo reuse only |
| › does NOT reuse the group when an in-group steer flips pending→confirmed | COVERED-ELSEWHERE | SM "accepted input uses the input id rather than operation id and yields to a single injected echo" | optimistic "sending" row replaced by confirmed item, shown once |
| › empty previous render passes new items through unchanged | MECHANISM-REMOVED | — | array identity of the old reconciler |
| › plain (non-group) messages pass through by their own identity | MECHANISM-REMOVED | — | array identity of the old reconciler |
| browser steps stay together under the first tool id without copying the reply | COVERED-ELSEWHERE | BA "18.55 one browser group under the first id and one final reply" | |
| one browser task per card › joins the same task across the assistant's progress narration | COVERED-ELSEWHERE | BA "18.56 unbroken narration in order with the final answer outside" | |
| › keeps its id while later steps stream in, live and after completion | COVERED-ELSEWHERE | BA "18.57 first identity stays stable through live growth and completion" | |
| › does not join across another tool | COVERED-ELSEWHERE | BA "18.58 other tool" | |
| › does not join across a steer | COVERED-ELSEWHERE | BA "18.59 steer" | |
| › does not join across a wakeup | COVERED-ELSEWHERE | BA "18.60 wakeup" | |
| › does not join across a turn end | COVERED-ELSEWHERE | BA "18.61 turn end" | |
| › does not join across a sub-agent | COVERED-ELSEWHERE | BA "18.62 sub-agent" | |
| › does not join across sub-agent reasoning | COVERED-ELSEWHERE | BA "18.63 child reasoning" | |
| › does not join across a new user turn | COVERED-ELSEWHERE | BA "18.64 next user turn" | |
| › never puts two handoffs in one card, adjacent or across narration | COVERED-ELSEWHERE | BA "18.65 one handoff per card even across narration" | |
| › a returned handoff's follow-up steps join, but not across the wakeup message | COVERED-ELSEWHERE | BA "18.66 follow-up after return stops at the wake message" | |
