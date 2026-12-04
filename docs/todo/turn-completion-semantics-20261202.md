# “一轮算不算完成”的统一语义 — 现状核对与技术方案

日期：2026-12-02　状态：收敛后的两项已随 #465 合入；其余范围以路线图 TG-1 至 TG-7 和 D9 为准　基线：main `2f029fe98`（工作树另有未提交改动，不影响本文涉及文件）

## 范围收敛（2026-12-02 用户：先不处理到那么极限）

本期只做两件事，其余（P2、P4、P5、P6、Q1–Q3）都放到后续，遇到真实问题再做：

1. **core：一轮结束时顺带看一眼后台任务登记表。** 只要还有子代理、后台任务或 `wait_for_exit` 的 shell 在跑，就把 `backgroundPending` 置为 true。这样 Mimi 不会在后台还在跑时报“完成”（C1/C2）。改 `turn-outcome.ts` 加 `background-work.ts` 里一个小查询，`session-outcome.ts` 不用改。
2. **CC：加上 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`，收到 `idle` 就算这一轮结束。** 现有的进程退出、扣住 `result` 的逻辑原样保留作兜底，10 秒宽限和杀进程的行为这期先不动。

## 0. 一句话

CodeShell 已经把“这一轮为什么停”（`TerminalReason`）和“这一轮做了什么”（`TurnOutcome`）分开了，**缺的是第三层：这个会话现在还有没有没干完的活**。这一层目前由“工具当时有没有要求挂起”这个过程标记来代替，跟后台任务的真实情况会对不上；外部运行时（CC / Codex）这一层也各自缺信号。方案是：让这一层**从事实推出**（后台任务登记表 + 待回答问题），三个运行时都映射到同一个形状上。

---

## 1. 业界参照（Codex / CC 为本机实测，其余凭已有知识、未逐家核最新版）

|                        | 一步怎么停                               | 一轮结果                                                                                                   | 会话状态                                                                                                                                                                                                      | 任务完成由谁说了算   |
| ---------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Codex 0.172 app-server | 没有工具调用                             | `turn/completed` 的 `turn.status`：completed / interrupted / failed                                        | `thread/status/changed`：idle / active{waitingOnApproval, waitingOnUserInput} / systemError；后台终端跨轮存活、**不会自动续轮**，另有 `thread/backgroundTerminals/list`（experimental）                       | 无，停下=交还控制权  |
| CC 2.1.333 `-p`        | 没有工具调用                             | `result` 带 subtype（success / error_max_turns / error_during_execution）；**一个进程可以有多个 `result`** | `system/session_state_changed`：idle / running / requires_action（要设 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`）；**后台任务没完就一直 running**，完成后自动再跑一轮；`background_tasks_changed` 带任务列表 | Stop hook、/goal     |
| OpenHands              | 同上 + `finish` 动作                     | FINISHED / ERROR / STOPPED / PAUSED                                                                        | RUNNING / AWAITING_USER_INPUT                                                                                                                                                                                 | 模型显式 finish      |
| Cline / Roo            | 必须调 `attempt_completion`              | —                                                                                                          | —                                                                                                                                                                                                             | 显式声明 + 用户确认  |
| Gemini CLI             | 没有工具调用后，再用小模型判断“该谁说话” | —                                                                                                          | —                                                                                                                                                                                                             | 防止“说要去做却停了” |

实测记录（CC，后台 `sleep 8`）：`3.6s result STARTED` → `10.9s task_notification` → `12.1s result FINISHED` → `12.1s session_state_changed idle` → `12.9s 进程退出`。后台 `sleep 600`：第一个 `result` 后一直不发 idle、进程不退出。

**共识**：

1. 一步的停止只看结构（有没有工具调用），不读文字。
2. “循环停了”≠“任务做完了”。
3. 会话状态（idle / running / 等用户 / 等后台）是独立的一维，应当由运行时直接给出，而不是消费方去推。

---

## 2. 现状核对（逐条带出处）

### 2.1 CodeShell 自己的引擎（core）

**一步/一轮的判据 —— 没问题**

- `core/src/engine/turn-loop.ts:1639` 没有工具调用就是最终回答；截断续写 `:1498`，截断的工具调用 `:1455`，插话 `:1655`，Goal 判定 `:1690` 起。
- `turn_complete.reason` 是 `TerminalReason`（`core/src/types.ts:660`，13 种），另有 `completionKind`（`types.ts:703`：`background_wait` / `goal_control_stop` / `limit_stop`）和 `outcome: TurnOutcome`（`types.ts:737`）。

**“还有后台活”现在怎么判**

- 工具启动后台工作时调用 `ctx.runYield.request("background_notification")`：Bash 后台（`bash.ts:159`）、Agent 后台（`agent.ts:714/987`）、DriveAgent（`coding/src/tools/drive-agent.ts:1411/1536`）、视频生成（`generate-video.ts:447`）。
- 引擎在工具批次之后 `peek` 到这个请求就挂起，返回 `completed + completionKind:"background_wait"`（`turn-loop.ts:2091`；插话后的分支 `:1663`）。headless 和子代理里这个请求被屏蔽（`engine.ts:1286`）。
- `TurnOutcome.backgroundPending` **只等于** `completionKind === "background_wait"`（`turn-outcome.ts:53`），**不看后台任务登记表**。
- 后台任务登记表其实已经有统一视图：`listRunningBackgroundWork(sessionId)`（`tool-system/builtin/background-work.ts:44`，覆盖子代理 / 任务 / shell 三类），但只有 Goal 判定器（`hooks/goal-stop-hook.ts:929`）和 UI 在用。
- 后台完成后由 `core/src/protocol/server.ts:741` 订阅通知总线，`maybeWakeIdleSession`（`:802`）把结果作为新的一轮唤醒会话。

**由此得出的缺口（代码推断，待测试复现）**

| #   | 场景                                                                      | 现在报什么                                                                                                                               | 实际                                                                                                        |
| --- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| C1  | 一轮里同时启动了后台 A、B；A 先完成唤醒了新一轮，这一轮没再启动后台就结束 | `completed`，`backgroundPending:false` → Mimi 判 **done**                                                                                | B 还在跑，跑完还会再唤醒一轮                                                                                |
| C2  | 后台还在跑时用户发了新消息，这一轮没启动后台就结束                        | 同上，判 **done**                                                                                                                        | 后台还在跑                                                                                                  |
| C3  | Bash 后台**省略** `background_behavior`                                   | `bash.ts:149` 默认按 `wait_for_exit` **挂起**；但 `bash.ts:155` 传给登记表的 `waitForExit` 是 **false**（注释说省略的多半是 dev server） | 同一个事实两处解释相反：本轮挂起等它退出，登记表却把它当服务。若是 dev server，会话会一直停在“等待后台结果” |
| C4  | 服务型 shell（`continue`）意外退出                                        | 也会发完成通知、唤醒一轮                                                                                                                 | 合理，记录即可                                                                                              |

**用文字判断状态（违反“不读给人看的文案”约定）**

- `desktop/src/main/pet/pet-state-aggregator.ts:663` 与 `desktop/src/renderer/pet/petWidgetActivity.ts:227`：`session.summary === "等待后台结果"` 被当作“在等后台”的判据。这个文案由 `pet-state-aggregator.ts:174`、`pet/src/session-index.ts:93/385` 写出。需确认是否只为兼容旧数据。

**停止原因**

- `core/src/llm/stop-reason.ts` 只识别截断（`length` / `max_tokens`）。Anthropic 的 `refusal`、OpenAI 的 `content_filter` 都按正常完成处理，界面上看不出来。`pause_turn` 只有服务端工具会出现，core 目前没用（已 grep 确认），暂不需要。

### 2.2 消费方

- `desktop/src/main/pet/session-outcome.ts` 是唯一解释者，`:634` 用 `outcome.backgroundPending`（或旧的 `completionKind`）→ `waiting-worker`，否则 `didWork ? done : idle`。**它的逻辑是对的，问题出在上游 `backgroundPending` 不全**：修好 core 就能连带修好 Mimi 提醒、长任务协调器（`pet-long-task-coordinator.ts`）和任务收件箱（`task-inbox-sources.ts:691`）。

### 2.3 外部运行时：Claude Code（`coding/src/external-runtimes/claude-code/`）

- 一个 `claude -p` 进程跑一轮，stdin 写一条消息后立刻关闭（`runtime.ts:399`）；**进程退出才算这一轮结束**（`runtime.ts:385`）。
- 收到 `result` 时把它连同结束事件一起扣住（`held`）；之后出现模型或工具活动，就作废这个 `result`、重新打开这一轮（`runtime.ts:324-337`）。
- “只是挂着等后台” = 已扣住 `result` + 之前有过活动（`worked`）+ 安静满 10 秒（`DEFAULT_IDLE_GRACE_MS`，`runtime.ts:93`、`:453`）。用户发下一条消息时，满足这个条件就杀掉进程（`releaseIdle`，`:490`）。
- 没有设置 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`，`system` 消息里只处理了 `init`；`task_started`、`background_tasks_changed`、`session_state_changed` 都没有转换。

缺口：

- **K1**：结束时刻、是否只是挂着，全靠时间和活动类型推测，而 CC 自己会直接给出 idle 和后台任务列表。
- **K2**：只有 `stream_event` / `assistant` / `user` 三种消息算活动。后台子代理工作时主要发 `task_progress` 这类 system 消息，于是超过 10 秒就会被当成“只是挂着”，用户一发新消息就被杀掉（注释本意只针对后台 shell）。读代码推断，未实测。
- **K3**：CC 内部的后台任务没有进入 CodeShell 的会话状态，Mimi 看不到 CC 在等什么。

### 2.4 外部运行时：Codex（`coding/src/external-runtimes/codex/`）

- `turn/completed` → `turn_complete`（`event-translator.ts:247`）。处理了重复送达、可重试的 `error` 不算结束、app-server 断开时补一个结束（`runtime.ts:654`）。**一轮结束的判断正确。**
- 没有处理 `thread/status/changed`（grep 无结果），也没有用到 `backgroundTerminals/list`。
- 外部运行时里 CodeShell 自己的工具（DriveAgent 等）启动的后台工作，通过 `external-runtime-run-envelope.ts:93 yieldsToBackground()` 补上 `background_wait`（`external-runtime-state.ts:846`），这部分是好的。
- **X1**：Codex 自己的后台终端（`unified exec`）在一轮结束后仍然活着，但不会唤醒模型。它在语义上是“服务”，不是“等它回来”，所以**不应标成 waiting_background**，否则会永远等下去。目前没有标，结果是对的；只是 UI 和 Mimi 看不到这些进程。

---

## 3. 目标模型

```
① step     有没有工具调用                       — 不改
② run      循环为什么停：TerminalReason（细）→ RunStatus（粗：completed/interrupted/failed/limited）
③ session  现在的状态：running | waiting_user | waiting_background | idle
           = 由事实推出：循环在不在跑 + 有没有待回答的问题 + 登记表里有没有“会回来的”后台工作
④ task     做完没有：只来自显式信号（complete_goal / 判定器 / 用户）— 已有，不改
```

关键定义：**“会回来的后台工作”（wake-bearing）**指完成时一定会发通知并唤醒会话的工作：后台子代理、后台任务（视频、DriveAgent）、声明为 `wait_for_exit` 的 shell。服务（`continue` 的 shell、Codex 的后台终端）不算，它们只作为“附带的常驻进程”展示。

可以对外说“做完了”的条件 = ② completed + ③ idle + ④ 已满足或不适用。

---

## 4. 技术方案

### P1 core：`backgroundPending` 改为从登记表推出（修 C1/C2/C3）

1. `background-work.ts` 新增 `listWakeBearingWork(sessionId)`，返回子代理（running）、任务（running）、`waitForExit` 为真的 shell（running / starting）。`BgShell` 的公开快照要带出 `waitForExit`（内部已有，`background-shell.ts:161`）。现成的 `hasExitWaitForSession`（`:479`）可以并入。
2. `TurnOutcome` 新增 `pendingWork?: Array<{ kind, label }>`（只带描述，不带输出），`backgroundPending = completionKind === "background_wait" || pendingWork.length > 0`。在 `turn-outcome.ts` 发 `turn_complete` 时取一次快照，由引擎注入查询函数，保持 `turn-outcome.ts` 不直接依赖全局登记表，方便测试。
3. 子代理和 headless 场景照旧屏蔽挂起（`engine.ts:1286`）；`pendingWork` 只在能被唤醒的会话里报告，与挂起的屏蔽条件用同一个判断函数，避免两处说法不一致。
4. **C3 需要你拍板**（见 §6 Q1）。推荐把 `background_behavior` 改成后台启动时必填（`bash.ts` 校验直接报错），去掉“省略时到底算什么”的歧义；挂起与登记表都只认显式声明。
5. 服务型 shell 不进入 `pendingWork`。UI 如果需要，另外列出“附带的常驻进程”。

影响：`session-outcome.ts` 已经按 `backgroundPending` 分支，不用改逻辑；需要补的是 C1/C2 场景的回归测试。

### P2 消费方：去掉文案判断（TG-1 已实现）

- `pet-state-aggregator.ts:663`、`petWidgetActivity.ts:227` 删掉 `summary === "等待后台结果"`，只认结构字段。先确认旧数据有没有“只有 summary、没有 completionKind”的情况；如果有，在读入时迁移成结构字段，而不是继续比较文案。

### P3 CC 运行时：用 CC 自己的状态信号（修 K1/K2/K3）

TG-2 已接入 Claude CLI 的结构事件。工作台在同一次运行的子代理返回前保留排队输入；只有完整的纯 shell 列表和该轮结果允许让出进程。恢复时无用量的旧通知仍等原用户输入。旧 CLI 以实际进程退出收尾。macOS Electron 的 `e2e-external-session-acceptance.mjs --background-queue` 用脚本 CLI 驱动两条真实工作台消息，核对第一条回复与第二条实际恢复调用。

1. 启动时加 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`（走 `buildRuntimeSpawnEnv`）。
2. 翻译器：
   - `result` → 只出用量和错误，**不再出 `turn_complete`**（`event-translator.ts:307`）；
   - `session_state_changed{idle}` → `turn_complete`（原因取最后一个 `result` 的 subtype / is_error）；
   - `requires_action` → 记录“在等用户”（目前权限走 MCP 提示工具，已经能看到；这里只做状态对齐）；
   - `background_tasks_changed` → 更新这个外部会话的待完成后台列表，汇入 P1 的 `pendingWork`。
3. 运行时：
   - 判断“只是挂着” = 最后一条是 `result` 且后台任务列表非空。完全由结构判断，**删掉 10 秒宽限、`worked` 标记、`heldAt`**；
   - 列表里有后台子代理时，下一条消息到来**不杀进程**，而是排队，等 idle 后再发（K2）。只有 shell 型后台时保持现在的“杀掉、下次恢复时由 CC 报告已停止”的行为。这一点也请你拍板（§6 Q2）；
   - 进程退出仍然兜底：没见到 idle 就退出 → 用扣住的最后一个 `result` 收尾（兼容不认这个环境变量的旧版 CC）。
4. 版本风险：这个环境变量 CC 文档没写。兜底路径保留，加一条日志（`claude.session_state_unavailable`）便于发现它失效。

**更彻底的备选（不在本期）**：像官方 SDK 一样让 CC 进程常驻、stdin 不关闭，后续消息直接写进去，由 CC 自己排队。这样就不存在“杀进程”的问题，但改动面大（进程生命周期、恢复、权限桥），单独立项。

### P4 Codex 运行时：补齐状态，不改结束判据

TG-3 已实现。线程等待信号只用于展示；输入和审批仍由已有请求处理。每个拥有实验能力的连接在收到本轮结束后读取最多 16 个后台终端标识，超时或旧服务器不支持时照常报告原始终态。

1. 处理 `thread/status/changed`：`active.waitingOnApproval / waitingOnUserInput` → 等用户（与审批卡片对齐，主要用于 Mimi 状态）；`systemError` → 记录错误。
2. 一轮结束后，如果 app-server 开启了 experimental 能力，调用一次 `thread/backgroundTerminals/list`，把结果作为“附带的常驻进程”展示，**不计入 `pendingWork`**（X1：Codex 不会自动续轮）。未开启 experimental 就跳过，不为此开启。

### P5 停止原因：拒答 / 内容过滤可见

TG-4 已实现。桌面、手机网页和终端显示提供方的停止原因。Mimi 在会话提醒中报告本轮受阻，委派账本保留中断原因；重复提交可取回原始回执。

- `stop-reason.ts` 新增 `classifyStop(stopReason) → "truncated" | "refused" | "filtered" | "normal"`。Anthropic 的 `refusal` 和 OpenAI 的 `content_filter` 写进 `turn_complete.outcome.modelStop`，`reason` 仍为 `completed`，避免改动 `TerminalReason` 的所有消费方。
- `session-outcome.ts` 遇到 `modelStop` 时不报 done，报 blocked（新增 reason `model_refused`）。

### P6（可选，不在本期）提前停下检查

只对长任务 / Mimi 委派的会话启用：一轮正常结束、没有后台工作时，用辅助模型判断一次“是不是话没说完就停了”。不写词表或规则。成本和误报需要单独评估。

### 不做的事

- 不在非 Goal 模式强制显式声明完成（Cline 式），聊天体验代价太大。
- 不把 `TerminalReason` 改成粗分类；粗分类用 `runStatusOf(reason)` 函数派生，不新增持久化字段。

---

## 5. 测试计划

| 层           | 用例                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| core 单元    | C1：启动 A、B → A 唤醒的这一轮结束时 `backgroundPending` 为 true、`pendingWork` 含 B；B 完成后的那一轮为 false                        |
| core 单元    | C2：后台运行中用户发消息，这一轮结束仍报告 pending                                                                                    |
| core 单元    | 服务型 shell 不计入；`wait_for_exit` 计入；子代理 / headless 不报告                                                                   |
| core 单元    | （按 Q1）省略 `background_behavior` 被拒绝                                                                                            |
| desktop      | `session-outcome` 对 C1/C2 产出 `waiting-worker` 而不是 `done`；Mimi 提醒不误报“完成”                                                 |
| desktop      | 去掉文案判断后，旧数据迁移用例                                                                                                        |
| CC 运行时    | 用录制的 stream-json 夹具（本文 §1 的两段实测）：多个 `result` 只在 idle 处结束；无 idle 时退出兜底；后台子代理期间提交新消息不杀进程 |
| Codex 运行时 | `thread/status/changed` 映射；`backgroundTerminals/list` 不影响结束判断                                                               |
| 真机         | 按“用真实模型试跑”的约定：隔离 HOME，CC 和 CodeShell 引擎各跑一次“后台 A/B 两个任务”的场景，记录 Mimi 状态变化                        |

测试文件按分片上限并入现有文件（`turn-outcome.test.ts`、`session-outcome` 现有测试、`claude-code/runtime.test.ts`、`codex/event-translator.test.ts`）。

## 6. 待决问题

- **Q1（D9 已定，TG-5 已实现）**：后台 Bash 必须显式选择 `continue` 或 `wait_for_exit`。省略时引擎在本轮将参数错误返回给模型，进程和等待记录都不会创建。
  A. 改为必填，省略直接报错（推荐）；
  B. 省略一律按服务处理，不挂起；
  C. 保持现状（挂起，但登记表当服务），只补文档。
- **Q2**：CC 有后台子代理在跑时用户又发了消息：排队等它结束（推荐），还是像现在一样杀掉？
- **Q3**：P6（辅助模型判断是否提前停下）要不要列入下一期？

## 7. 建议顺序与规模

P1 + P2（core 与消费方，修 Mimi 误报“完成”，最直接）→ P3（CC）→ P5 → P4。每期一个 PR。P1 预计改动 core 的 4–5 个文件和桌面端 2 个文件，主要工作量在测试。
