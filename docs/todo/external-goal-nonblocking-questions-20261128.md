# 外部运行时 Goal：提问不再阻塞（技术方案）

日期：2026-11-28 · 状态：已实现（分支 `feat/goal-nonblocking-questions`，见文末“实现说明”） · 范围：`packages/desktop`（外部运行时 Goal 控制器 + 渲染层）、`packages/core`（goal 生命周期 / 事件类型）

## 1. 问题

外部运行时（Claude Code / Codex）里的 CodeShell Goal 一旦调用 `wait_for_user`，就会**硬停**到用户回复为止：

- `ExternalRuntimeGoals.waitForUser()`（`external-runtime-goals.ts:337`）立刻 `markGoalWaiting(…, "user")`，设 `run.awaitingUser = true`、停表，工具返回 “End your turn now”。
- `afterTurn()`（`:699`）看到 `awaitingUser` 返回 false，service 循环（`external-runtime-service.ts:1938`）不再注入续跑。
- `isWaitingForUser()`（`:508`）同时挡住后台任务完成后的自动唤醒（`external-runtime-service.ts:777`）。
- 没有超时、没有跳过；consent 级只有“同意 / 不同意”。

实例：`s-mx0bvrye-3ad84103`（CC，目标“优化直到 weekly limit 刷新”）在 22:23 问“能否 push 并开 PR”，goal 停了 20 分钟，期间本可以继续处理 `perf-review-20261128-followups.md` 里的事项。11-11 的 Codex 会话 `s-mw4q76at-82b430f2` 也一样，说明这是 CodeShell 控制器的问题，与运行时无关。

## 2. 参照：Codex 原生 goal（`~/codex/codex-rs`，8703d32bd0）

| 方面 | Codex | CodeShell 现状 |
|---|---|---|
| goal 状态 | active / paused / blocked / complete，**没有 waiting-for-user** | active / paused / waiting(background\|user) / terminal |
| 提问 | `request_user_input_async`：立即返回、不结束本轮，回复作为新的用户消息到达 | `wait_for_user`：结束本轮并停住 goal |
| 续跑 | `continue_if_idle()`（`ext/goal/src/runtime.rs:434`）：线程空闲且 goal Active 就开新一轮 | 有未答问题就不续跑 |
| 何时停 | 同一阻塞连续 3 轮才允许 `update_goal(blocked)`；连续 3 轮空的自动轮次就停（`accounting.rs:238`） | 问一次就停 |
| 暂停 | 只能由用户发起（“never pause on your own initiative”） | 同 |

结论：**提问和停住要拆开**。提问是通知，停住只在“确实没有不依赖答案的工作可做”时发生，而且由宿主根据证据判断，不是问一次就停。

## 3. 目标 / 非目标

**目标**
1. `wait_for_user` 不再停住 goal：问题卡挂着，goal 继续做不依赖答案的工作。
2. 只有确实无事可做时才停到 `waiting/user`，沿用现有持久化和 Mimi 通知。
3. consent 语义不变：同意之前不执行对应的 L2 动作。
4. 用户在 goal 运行中也能回答问题卡（走排队 + yield，不打断当前 provider 轮次）。

**非目标**
- 原生引擎的 goal（它的 `ask_user` 已经是异步的，有倒计时，见 PR#309/#310）。
- 宿主层强制拦截 L2 动作（比如拦截 `git push`），仍靠提示词约束 + 运行时自身的权限审批。
- 更改工具名。`wait_for_user` 名字保留，避免牵动工具白名单、契约测试和旧 transcript。

## 4. 设计

### 4.1 状态模型

问题从 goal 的 phase 里拆出来，变成独立属性：

```
goal phase:     active ──(无事可做)──▶ waiting/user ──(用户回复)──▶ active
open question:  none ──wait_for_user──▶ open ──(用户回复 / goal 结束)──▶ none
```

- **open**：问题已展示，goal 仍是 `active`，照常续跑、计时。
- **parked**：问题仍是 open，goal 停在 `waiting/user`，即现在的行为，保留不变。

### 4.2 工具契约（`external-runtime-goal-tools.ts`、`shared/goal-questions.ts`）

`wait_for_user` 的语义改成“提问”：

- 首次调用：校验后记录 open question，发 `goal_progress`（带问题），返回：
  > CodeShell shows the question to the user. The goal keeps running: continue with work that does not depend on the answer; do not repeat the question in your reply. Do not perform the asked action until the user agrees (consent).
- 已有 open question 时用**同一个问题**再调用：表示“除了等答案已无事可做”，本轮结束后停住（与 `wait_for_background` 对称）。返回 “The goal parks when this turn ends …”。
- 已有 open question 时问**不同的问题**：保持现状，拒绝并要求把所有待决事项放进同一个问题（`:399-402`）。
- 每轮最多一次、不重复问已关闭的问题：保持现状（`closedQuestions`）。

工具描述改为 “Ask the user without stopping the goal …”。参数 schema 不变。

### 4.3 控制器（`external-runtime-goals.ts`）

`ExternalGoalRun` 新增：
- `parkForUser?: boolean`：本轮结束后停住（取代现在“问即停”的 `awaitingUser`）。
- `questionRemindedTurns: number`：带着 open question 连续空转的轮数。

`waitForUser()`：
- 新问题：持久化 open question（见 4.5），**不再** `markGoalWaiting`，**不**设 `clockStoppedAtMs`，发带 `questionState: "open"` 的 `goal_progress`。
- 同一问题再次调用：`run.parkForUser = true`。

新增 `userQuestionTurnEnd(run): "park" | "continue"`，在 service 循环里与 `backgroundTurnEnd` 并列调用。停住条件取并集：
1. 模型显式停住（`parkForUser`）；
2. 有 open question，且本轮 `turnToolCalls === 0`，并且上一轮已经提醒过（参照 `backgroundTurnEnd` 的 `idleAfterReminder`）。

命中时调用新的 `waitForUserAnswer(run)`。它把现在 `waitForUser()` 里的停住逻辑原样搬过来：`markGoalWaiting(…, "user", asked)`、停表、发 `questionState: "parked"` 的 `goal_progress`，并把 `finalOutcome.completionKind` 设成 `"user_wait"`（Mimi 收尾判断用）。

`afterTurn()`：判断条件 `run.awaitingUser` 改成 `run.parkForUser`。非停住的轮次照常发 `goal_progress`，**每次都带上 open question**（见 4.6，渲染层靠它保持问题卡）。

`no_progress` 计数：模型只是复述“在等你回复”时，`stopBlocks` 会累加。第 2 条会在 `maxStopBlocks` 之前先停住，所以不会因为等答案被误判成 `no_progress` 暂停。需要确保停住的轮次不计入 `stopBlocks`，与 `waitingForBackgroundWork` 同样处理。

`isWaitingForUser()`：改成**只**看 parked（`lifecycle.phase === "waiting" && waitKind === "user"`），不再因为 `pending()` 存在就返回 true。这样有 open question 时，后台任务完成照样能唤醒 goal。

`instruction()` 里的 `:836` 提醒保留，措辞改为：
> The user has not yet answered: … It is still shown to them. Continue with work that does not depend on it and do not perform the asked action. If nothing else is left, call wait_for_user again with the same question; the goal then parks until they reply.

`:829` 的 “the goal stops until they reply … end your turn after the call” 改成与 4.2 一致。`:828` 的 L2 规则不变。

### 4.4 Service 循环（`external-runtime-service.ts:1930-1977`）

```ts
const bg = this.goals.backgroundTurnEnd(goalRun, this.awaitsBackground(sessionId));
const userPark = this.goals.userQuestionTurnEnd(goalRun) === "park";
// afterTurn(…, waitingForBackgroundWork || userPark)
if (userPark) { waitForUserAnswer(goalRun); completionKind = "user_wait"; return; }
if (bg === "park") { …现有逻辑… }
```

同时有后台任务在跑和 open question 时，优先停在 background：后台任务完成会唤醒 goal，问题卡依旧挂着。

用户回复路径不变：非 injected 的提交会调用 `userReplied()`，关闭问题并清掉持久化的问题字段。goal 运行中回复走现有的 `yieldGoal` 通道（`useRunController.ts:1000` 的 goalYield），在下一个 provider 轮次边界插入。

### 4.5 持久化（`packages/core/src/goal/lifecycle.ts`、`session-manager.ts`）

现在问题只能挂在 `phase: "waiting"` 上。改为：
- `GoalLifecycleBaseV1` 增加可选的 `question?: GoalWaitQuestion` 和 `questionRunId?: string`，各个 phase 都能带。旧解码器会忽略未知键，旧版本读到新数据只是看不到问题卡，不会损坏数据（满足“严格校验叠加旧数据”那条约束）。
- `armGoalLifecycle()`（waiting→active）**保留** `question`，不再删掉。
- 新增 `SessionManager.setGoalQuestion(state, goal, detail | undefined)`：做 revision 校验后写入或清除，复用现有的锁和写入路径。
- `persistedGoalQuestion()` 改成任何非 terminal phase 都读得到问题；`goalBlocksAutomaticContinuation()` 不变，仍然只有 parked 才阻塞自动续跑。
- 兼容读取：旧记录 `waiting/user + question` 仍按 parked 读出，行为与现在一致。

### 4.6 事件与渲染层

`StreamEvent["goal_progress"]`（`core/src/types.ts:893` 附近）新增 `questionState?: "open" | "parked"`。
- 新版本只要有 open question，`goal_progress` 就一律带 `waitingForUser` 和 `waitingForUserDetail`。
- 字段缺省视为 `"parked"`：重放旧 transcript 时保持原来的展示。

渲染层改动（desktop renderer。web 和 `/mobile` 渲染的是同一个 DesktopApp）：

| 位置 | 现状 | 改为 |
|---|---|---|
| `messages-reducer/goalEvents.ts:107` | 任何新进度都覆盖 `waitingForUser`（“Goal is moving again”） | 照常取事件里的值；新版本每条进度都带问题，所以问题卡能保留 |
| `activeGoal` | 只有 `waitingForUser` | 增加 `questionParked: boolean` |
| `goalClock.ts:23/35/58/67/196` | 有 `waitingForUser` 就停表 | 改成看 `questionParked` |
| `chat/GoalBar.tsx:149/227` | 有问题就显示“等待你的回复” | parked 时显示“等待你的回复”；open 时显示运行中，外加一个“有 1 个待回复问题”的标记 |
| `ChatView.tsx:2189-2194` | `replyDisabled={controlsDisabled}`，忙时不能回复 | 改用 `inputDisabled`；忙时 `onSend` 走排队，加上 `continueGoal`，触发 goalYield |
| `useRunController.ts:412` `restoreUnsentGoalReply` | 以 `waitingForUser` 判断 | 逻辑不变，同时带上 `questionParked` |

`goal/get` 的结果（`get()`，`:177`）同样加上 `questionState`，重载页面后可以恢复。

### 4.7 Mimi / 通知

`persistedGoalAttention()` 现在只认 paused 和 waiting。建议：
- **consent**：问题一 open 就通知（attention 增加 `kind: "question", parked: false`），因为用户不点头，这一步永远不会做。
- **preference**：只在 parked 时通知，与现在一致。open 期间模型会按默认值继续，不打扰用户。
- `pet-notice-goal-reconcile.ts` 按 `goalId + revision + question 文本` 去重。从 open 变成 parked 时不重复通知。

## 5. 兼容与迁移

- 不需要迁移数据：新增字段都是可选的，旧记录按 parked 读取。
- 外部会话在运行中途升级：内存里的 `awaitingUser` 不跨进程，重启后从持久化记录恢复。旧格式就是 parked，行为不变。
- 工具名和参数 schema 不变，所以 `index.exports`、`ipc-contract`、外部工具白名单都不受影响。工具描述改了，需要更新 `external-runtime-goal-tools.test.ts` 的快照或断言。
- 行数：`external-runtime-goals.ts` 现在 875 行。新增约 80 行，仍在 1500 的上限内。

## 6. 测试计划

测试分片已经顶到上限，新用例都加进现有文件。

**`main/external-runtime-goals.test.ts`**
- 首次 `wait_for_user`：goal 仍是 active，不停表，返回文案里没有 “End your turn now”。
- 同一问题再调一次：`parkForUser` 生效，本轮结束后进入 `waiting/user`。
- 有 open question 时空转一轮：先提醒；连续第二轮空转就停住。
- 停住的轮次不计入 `stopBlocks`，不会被误判成 `no_progress` 暂停。
- `isWaitingForUser()`：open 时为 false，parked 时为 true。
- `userReplied()` 能清掉 open question，也能清掉 parked 的问题。

**`main/external-runtime-service.test.ts`**
- 带 open question 的 goal 还会继续注入续跑。
- 后台任务完成能唤醒有 open question 的 goal。
- goal 运行中用户回复：排队、yield，下一轮带着回复启动，问题关闭。

**`core` lifecycle 测试**
- `question` 能挂在 active 上，waiting→active 时保留。
- 旧格式记录读出来是 parked。

**渲染层**
- `goalEvents` / `goalClock` 单测：open 时计时器继续走，parked 时停。
- `ChatView.goal-reply.browser.fixture.mjs`：忙时可以回复并进入排队；问题卡跨多条进度事件保持显示。

**回放**
- `tests/mimi-chat-replay`（改调度必须跑）。
- 用 `s-mx0bvrye-3ad84103` 的 transcript 做一次人工核对：旧事件重放后仍显示为 parked。

**真机**：CC 和 Codex 各跑一个 goal，诱导一个 consent 问题，确认 goal 在等待期间继续干活，回复后执行被问的那一步。

## 7. 实施顺序（建议拆成 3 个 PR）

1. **core**：lifecycle 字段、`setGoalQuestion`、`questionState` 事件字段，以及对应测试。纯加字段，不改行为。
2. **desktop main**：控制器、service 循环、工具文案和提示词、Mimi attention。这一步开始改变行为。
3. **desktop renderer**：`questionParked`、计时、GoalBar、忙时回复。

第 2 步合并前要先合第 3 步，或者两步一起合，否则问题卡会在运行中被后续进度事件清掉。

## 8. 待决

1. **preference 问题 parked 后是否自动超时取默认值？** Codex 没有这个机制。建议先不做：parked 说明确实没有别的事可做，等用户回复是合理的。
2. **consent 问题 open 时是否通知 Mimi？** 4.7 建议通知。如果嫌打扰，可以改成只在 parked 时通知。
3. **空转停住的阈值**：现在是“提醒一次后再空转一轮”，也就是第 2 轮停住。另一个方案是对齐 Codex 的 3 轮，代价是多花约 1 轮 token。

## 附：相关但独立的问题

同一个会话里，模型在用户回复后用 CC 自带的后台 Bash（`gh pr checks --watch`）盯 CI，然后调用 `wait_for_background`。CodeShell 看不到这个任务，返回 `ok:false`，模型就结束了这一轮。建议另开一项：让 `awaitsBackground()` 能识别外部运行时自己的后台任务（CC 的 `run_in_background`、Codex 的后台进程）。做不到的话，至少在提示词里说明这种情况不要调用 `wait_for_background`，而是继续做其他事。

## 实现说明（2026-11-28）

按推荐方案落地，和上文设计有以下出入：

- **事件字段**：没有用 `questionState`，而是新增 `openQuestion` / `openQuestionDetail`（结构与 `waitingForUserDetail` 相同）。`waitingForUser` 仍然**只**表示“已停下等回复”，所以 core 的 `turn-outcome`、`progress-meter`、Mimi 的 blocked 判定、旧 transcript 回放都不用改。
- **渲染层**：`ActiveGoal` 新增 `openQuestion` / `openDetail`，用 `goalQuestionOf()` 统一取“当前未答问题 + 是否已停下”。计时器仍然只看 `waitingForUser`，所以问题挂着时 goal 继续计时。
- **持久化**：active 阶段直接带 `runId` + `question`（与 waiting 阶段同名），新增 `SessionManager.setGoalQuestion()`。`saveActiveGoal` 重新进入同一个 goal 时保留问题，`armGoalLifecycle` 也不再清除问题，只有用户回复（`setGoalQuestion(…, {})`）或 goal 结束时才清。
- **停下规则**：`turnEndWait()` 合并了问题和后台任务两种判断，后台任务优先。提问那一轮不计入空转；之后空转一轮会在续跑提示里加 `<open_question>` 提醒，连续第 2 轮空转就停下（`EXTERNAL_GOAL_IDLE_TURNS_BEFORE_USER_PARK = 2`）。停下的那一轮不计入 `no_progress`。
- **Mimi**：consent 问题一挂出来就发一条非终态的 `blocked` outcome，但不设置 `state.blocked`，这一轮照常按 done/idle 收尾。同一会话同一问题只通知一次，后面重复携带的进度事件不会再通知。重启后 `persistedGoalAttention` 对 active 阶段的 consent 问题同样返回 `question`，去重键与实时通知相同，所以不会重复通知。
- **超时**：preference 问题停下后不做超时，与 Codex 一致。
- **未做**：浏览器 fixture（`ChatView.goal-reply.browser.fixture.mjs`）没有新增“忙时回答”的场景，本机缺 Playwright 浏览器；附录里 CC 后台 Bash 与 `wait_for_background` 的问题另行处理。
