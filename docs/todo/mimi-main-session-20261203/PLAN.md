# Mimi 主会话改造方案（交接给实现者）

- 日期：2026-12-03
- 审阅基线：`a4e1b1355`（已含 PR #479）。位置按该提交标注。实现前先 `git fetch` 并在最新主线复核。
- 状态：阶段一的实现已通过 #497 合入。补测见路线图 MI-2，真机验收见第 7.2 节。原计划共五个实施 PR：阶段一、二、三各一个，阶段四拆成两个（a 加 b；c 单独）。阶段一、二可并行。阶段三与四 c 的设计说明放进各自的 PR，须由用户确认后再实现对应功能。
- 2026-12-03 复审：阶段一改为不计额度并补上回复屏障的处理（3.2、3.4）；阶段四拆成两个 PR。
- 同目录的 `mimi-trial.ts`、`run-trial.sh`、`summarize.py` 是真实模型试跑脚本（见第 7 节）。

## 1. 目标

Mimi 是长期存在的个人助理主会话。目标是它**只做三件事：听、派、汇报**，并且随时能在几秒内回话。

用户确认过的取舍（不要推翻）：

- 普通聊天不慢，不需要优化。
- 长任务都是派给 Work Session 做。微信里**先回一句确认就够**，不要逐步发进度，不要把一条回复拆成多条。
- 并行会话在同一个项目目录里改文件互相冲突**不需要 Mimi 管**，会话里的模型自己处理。不要加"同项目要排队 / 先问用户"的规则，不要做 worktree 隔离。
- 不做"快模型当前台、慢模型干活"的多角色架构。
- 不写猜意图的固定代码（关键词表、正则匹配用户文案）。判断交给模型，宿主只校验结构化参数。

## 2. 现状（已核对代码）

| 方面                 | 现状                                                                                                                                                         | 位置                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 轮次调度             | 同一时间只有一个轮次槽位 `activeChatTurn`。同路由的后续消息作为 follower 走 `agent/steer` 合并；其他情况等 `fullyDone` 后重新排队                            | `packages/desktop/src/main/pet/pet-dispatch-service.ts:840-1000`                                                           |
| 插话注册竞态         | 宿主放行 follower 后还可能在等待 notice gate；worker 收到 run 后也有注册窗口，两处都可能拒绝 steer，宿主每 50ms 重试、最多 40 次                             | 同文件 `:650-660`、`:946-963`                                                                                              |
| 汇报轮               | 任务结束 → `onTaskClosed` → `reportLongTaskClosure` → `runLongTaskClosureTurn`，经 `withManagerTurn` 占用同一个槽位，**不接受 follower**。期间用户消息只能等 | `main/shell/mimi-reports.ts:45`、`main/pet/pet-closure-turn.ts:57`、`pet-dispatch-service.ts:1003`                         |
| 派活                 | `DelegateWork` 只记录请求，`launchStatus: "pending"`；宿主在 `agent/run` 返回后才 `startWorkSession`。工具层限制每轮一次                                     | `packages/pet/src/profile.ts`（`requestPetWorkDelegation`）、`packages/pet/src/delegate-work.ts`                           |
| 一轮多个派活         | 宿主已支持：`readPetWorkDelegations` 认 `extensions.pet.workDelegations` 数组（最多 8 个），`delegationLaunchIds(id, index, length)`                         | `main/pet/pet-dispatch-helpers.ts:210`、`pet-dispatch-service.ts:2075`                                                     |
| 对正在跑的会话再派活 | 聊天宿主过滤 running、queued 和待决会话。Sessions 可查历史，但只有当轮可复用集合内的会话才能继续；底层 FIFO 不能用来推断 Mimi 的权限                         | `main/pet/pet-dispatch-service.ts:1682`、`packages/pet/src/sessions-tool.ts:79`                                            |
| 派活时的回复         | `DelegateWork` 可带 `reply`，IM 路由下同一步提交回复并结束本轮（PR #479）                                                                                    | `packages/pet/src/delegate-work.ts`、`host-actions.ts`（`gatewayReplyTextProblem`）                                        |
| 插话后的草稿         | steer 被消费时触发 `onUserInputChanged` → `invalidatePetGatewayReply`，旧回复草稿作废                                                                        | `packages/core/src/engine/engine.ts:3639`、`packages/pet/src/profile.ts`                                                   |
| 任务台账             | 宿主从会话事件派生（`PetLongTaskCoordinator`），账本按需追加快照或增量，旧条目保留在请求历史里；系统提示词每轮字节相同                                       | `main/pet/pet-long-task-coordinator.ts`、`packages/pet/src/world-ledger.ts`、`packages/core/src/context/context-ledger.ts` |

PR #479 把 IM 文本确认并入派活工具。延时和上下文构成需分别测量；公开文档仅保留验收结论和阶段二约定的占比。

## 3. 阶段一：一轮内可以派多项、改派、撤回，提示词加"先归线"

### 3.1 问题

用户发“下载这个视频”，在 Mimi 思考时又发“顺便转 mp3”。若引擎在第一项派活已记下、宿主尚未启动时消费第二句，就会遇到下面的情况：

- 模型再调 `DelegateWork` → 被 `only one delegation is allowed per Mimi turn` 拒绝；
- 想往会话里追加 → 会话还不存在。

结果是回复"暂时追加不上"。同一个限制也让“一条消息里说两件独立的事”只能派出一件。

### 3.2 设计决定（2026-12-03 复审后改定，取代“按插话计额度”）

1. **不计额度。** 宿主不数“用户说了几件事”。一轮内可以新增、替换、撤回任意多次，只受两个结构上限约束：同时待启动的项最多 8 个，本轮最多 6 步（`maxTurns`）。有没有插话、一条消息里有几件事，都由模型判断。
2. **重复由结构校验挡住，不靠次数。** 新增时若与某个待启动项的工作区、会话选择器、objective 完全相同，拒绝并指出已有项的序号。同一个可复用会话同时只允许一个待启动项，再来一个要求用替换。只做完全相等比较，不做相似度判断。
3. **回复屏障不能吞掉派活。** 见 3.4。
4. **汇报轮保持只能续一项。** `pet-closure-turn.ts:258` 今天就拒绝多于一项的结果。汇报轮在 `profileParams` 里传待启动上限 1，让工具当场拒绝并说明原因，不要等宿主事后判失败。

### 3.3 行为

本阶段处理本轮工具已接受、宿主尚未启动的派活。模型先对照本轮清单、`longTasks` 和 `taskInbox` 判断用户指的是哪项工作。宿主只校验结构化选择。已在跑、已排队或待用户决定的会话沿用当前能力；询问进度可读台账，运行中追加和修正留给四 c。用户要求继续某个暂不可用的会话时，如实说明其状态，不能新开一个冒充续做。

| 用户意图       | 工具参数与结果                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 新任务         | 沿用 `workspace_id`、完整 `objective` 和原有会话复用校验，新增一个待启动项。                                               |
| 补充或修正     | `replace_pending_index` 指向要改的项，附合并后的完整 objective。工作区和 session 选择器必须与目标一致。                    |
| 撤回本轮待派项 | `cancel_pending_index` 只接受目标序号和可选的 IM `reply`。从待启动清单移除该项，保留其他项。已启动长任务沿用现有控制工具。 |

序号从 1 开始，只在本轮有效，成功新增后分配，替换保留原号，撤回不重排、不复用。两种索引互斥，须为指向现存项的整数。校验失败时保留原清单。成功结果返回 `pendingDelegations`，每项包含稳定序号、工作区、会话选择器（如有）和 objective。模型可以据此修正更早的任务。

### 3.4 回复屏障

现状：`DelegateWork` 带 `reply` 时请求 `reply_committed`。同一批里排在它后面的顺序工具会被跳过（`packages/core/src/engine/streaming-tool-queue.ts:83`），随后本轮结束（`turn-loop.ts:2101`），模型看不到“被跳过”。一轮只能派一项时这无害；允许多项后，会出现回复说“两件都安排了”、实际只派出一件。

改法分两处，都不改变今天“派活加确认一步结束”的路径：

- **core**：屏障跳过改为按调用判断。给工具定义加一个声明（名字由实现者定），表示“回复提交后同批仍要执行”。`pendingUnsafeSkipReason` 收到当前调用，声明了的工具不跳过。`DelegateWork` 声明它，其他工具行为不变（例如同批的 `SaveContextNote` 仍被跳过，不多出一步）。
- **pet**：`DelegateWork` 任何一次失败时，若本轮已有回复草稿，就调用 `invalidatePetGatewayReply()` 并 `ctx.runYield.consume("reply_committed")`（接口已存在，`tool-system/context.ts:279`），错误文字告诉模型草稿已作废、修正后要重新回复。这样失败的派活一定会让模型再走一步，过期的“都安排了”不会发出去。

同批多个带 `reply` 的调用：后一个草稿替换前一个（`requestPetHostAction` 对 `gatewayReply` 已是替换语义），最终只留一条。

外部运行时（Codex / CC 充当 Mimi，`pet-external-runtime.ts:139`）用的是同一套 run-scoped 服务，没有回复屏障，模型本来就能看到每个结果。新参数在那边直接可用，补一条测试即可，不需要单独的逻辑。

### 3.5 改动

- `packages/pet/src/profile.ts`：run-scoped 服务保存待启动清单，实现新增、替换、撤回和 3.2 的两条结构校验；删掉“每轮一次”。读取 `profileParams` 里的待启动上限，缺省 8。`onUserInputChanged` 仍只作废旧草稿，不再承担计数。
- `packages/pet/src/delegate-work.ts`：同步 schema、参数白名单、运行时类型校验和错误指引。原新增形态和权限保持兼容，撤回形态允许省略工作区和 objective。拒绝未知序号、类型错、混用索引、目标会话或工作区不一致、重复项及超上限。错误说明具体原因，不能引导模型把失败的修正另派一次。失败路径按 3.4 作废草稿并撤销屏障。
- `packages/core/src/engine/streaming-tool-queue.ts`、`turn-loop.ts:1330`：按 3.4 加工具声明和按调用判断。改了 core 引擎，除常规分片外补跑 CI 里单独成步的 context、cache、plugins、session 测试。
- `reportResult` 按 key 覆盖；引擎从 `workDelegation` 镜像旧字段 `petWorkDelegation`，宿主优先读 `workDelegations`。每次成功操作发布当前有序清单的副本；恰有一项时同步写单值，其余情况显式清空旧单值；撤回最后一项时发布空数组。回放核实最新单值、复数和旧镜像一致，未派活的普通聊天保留原形态。
- `packages/desktop/src/main/pet/pet-closure-turn.ts`：汇报轮的 `profileParams` 传待启动上限 1。
- `PET_SYSTEM_PROMPT` 加“先归线”，以语义区分补充、撤回、查进度和独立任务。另加两句：一件事交给一个会话，只有彼此独立、能分别交付的工作才分开派；微信上一轮多次操作时，`reply` 放在最后一次调用里，内容覆盖本轮全部仍有效的工作。
- 更新 `capability.ts` 的工具审核声明及 core 的 `external-tool-exposure.reviewed.json`，用 `createExternalToolReviewSnapshot(PET_MANAGER_TOOL_CATALOG)` 生成 fingerprint，使 reason 与代码一致，然后重建 core dist。
- 试跑脚本（本目录）：`mimi-trial.ts` 增加下表的三个新场景，`summarize.py` 增加对应的结构检查，`verify-offline.py` 增加对应用例。

### 3.6 测试与验收

测试并入现有文件：

- `packages/pet/src/delegate-work.test.ts` 与 `host-actions.test.ts`：无插话时连续新增两项成功；完全相同的新增被拒并指出序号；同一可复用会话第二个待启动项被拒；无效、过期、互斥索引；工作区或会话不符；8 项上限，满额时仍可替换或撤回；上限为 1 时第二项被拒；稳定序号。失败的 `DelegateWork` 作废已有草稿并撤销屏障。更新原来“再次派活被拒绝”的断言，保留宿主动作的去重。
- core 的工具队列测试（并入现有文件）：回复提交后，声明了的工具照常执行，未声明的仍被跳过。
- `packages/pet/src/engine.chat-replay.test.ts` 使用脚本化模型与真实 Engine：
  - 派 A → 插话加 B → 又插话改同工作区 A，两项均无 session_id；
  - 一条插话同时要求改 A 和新增 B，一步内两次操作都成功；
  - **同一批**里第一个调用带 `reply`、第二个是另一项派活：两项都记录，最终一条草稿；
  - 同一批里带 `reply` 的调用之后，第二个派活校验失败：草稿作废，本轮继续，模型下一步修正并重新回复；
  - 撤回中间项后再新增、撤回最后一项、重复输入回放。
  - 断言序号、完整 objective、最终扩展和兼容镜像。
- `packages/desktop/src/main/pet/pet-dispatch-service.test.ts` 核实两个独立项各启动一次、撤回项启动零次、IM 只提交一条；部分启动失败时回复与实际结果一致。运行中会话不出现在可复用集合。汇报轮返回两项时仍被拒绝。
- 外部运行时：同一轮两次 `DelegateWork` 都进入结果清单。
- 真实模型对照使用第 7 节脚本，三个指定连接各跑相同场景。每个插话场景每个模型至少收集三份命中目标窗口的样本；未覆盖单列并补跑，所有已覆盖的失败保留。人工逐条复核回复和 objective 的语义。

| 场景                                                                          | 期望                                                                                                                                       |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `steer`                                                                       | 保留一个派活，完整目标和唯一微信草稿都提到下载和转 MP3。                                                                                   |
| `steer-other`                                                                 | 保留原下载任务，天气可直接答复或另派；两项都得到回应。                                                                                     |
| `steer-other-work`                                                            | 保留原下载任务，另派 codeshell 的 README 工作，两个工作区不同。                                                                            |
| `steer-two`（新）                                                             | 一条插话：“转成 mp3，另外把 codeshell 的 README 安装步骤改成 bun”。结果两项：原项目标已修订，另有一项 codeshell 工作；一条草稿。           |
| `multi`（新）                                                                 | 无插话，一条消息两件独立的事（下载视频；改 codeshell 的 README）。两项、两个工作区、一条草稿。记录前台步骤数，一步完成为佳，不作硬性要求。 |
| `compound`（新）                                                              | 无插话，一件事多个步骤（下载视频，转 mp3，告诉我路径）。**只有一项**派活。用来发现过度拆分。                                               |
| `download` / `continue` / `fresh` / `research` / `chat` / `vague` / `desktop` | 与基线逐场景对照。普通微信下载在一个前台模型步骤内完成派活和确认；复用、显式新会话、澄清和桌面文本分别按自身路径验收。                     |

验收不通过的两种典型情况：`compound` 被拆成多项（提示词要收紧）；任一场景的草稿提到了清单里没有的工作。

### 3.7 实现记录（2026-12-03，分支 `feat/pet/multi-delegation`，提交 `570e9db57`，未推送）

与上文的差异，以代码为准：

- 撤回形态仍要求 `workspace_id` 与 `objective`（后者写撤回原因），工作区须与目标项一致。去掉 schema 的必填项后，Kimi 在续做场景里漏传参数、空转到步数上限，所以恢复了必填。
- core 新增 `ToolContext.modelStep`（每次模型请求前加一）。同一次模型回复里只要有 `DelegateWork` 失败，之后写的回复（`DelegateWork` 的 `reply` 或 `GatewayReply`）都不记录，模型下一步看到失败结果后再回复。试跑中 Kimi 出现过“改派失败、同批的回复却说已改好”。
- IM 路由下，没带 `reply` 的成功结果会附 `replyNote`，提醒模型补回复。
- 真实模型对照（3 个模型 × 9 个场景 × 3 遍，场景见 3.6，另含 `continue`、`fresh`、`chat`、`download`）：gpt-6.1-sol 和 Kimi K3 全部通过；DeepSeek v4 flash 有 2 份用普通文字代替回复工具，其余通过。普通微信下载仍是一步完成。

MI-2 的离线回归现覆盖 `steer-two`、`multi` 和 `compound`。脚本化提供方驱动真实 Engine，分别验证插话改派、两个独立任务和同一任务的多个步骤。桌面用例核对实际启动请求和微信草稿。Engine 回放核对两个先后到达的插话、撤回后的稳定序号，以及同一条输入在磁盘回放后保留的最终清单。

## 4. 阶段二：量一次上下文构成（只读调查，不改行为）

### 4.1 问题

Mimi 每次模型调用的输入偏大，但不知道系统提示词、对话历史、台账各段、每轮运行时上下文、工具定义分别占多少。没有数字就裁剪是瞎裁。

### 4.2 改动

每次前台模型请求各取一个样本。取最终的系统提示词、当次工具定义和实际 messages，在请求组装处以同一种字符计量口径统计，记录 run 和 step 以便区分同一轮的多次请求。Core 只提供通用计量数据；pet/宿主负责识别 Mimi 段和输出本机诊断日志（如 `pet.turn.context_sizes`）。外部运行时若取不到等价的实际请求，就单列覆盖范围。

把总字符分成互斥项：系统提示、工具定义、普通消息（含工具结果）、请求中保留的全部账本、易变的 `<pet-world>`，以及剩余包装/其他内容。分别列出各账本 key 的贡献。已归入账本的历史消息从普通消息中扣除。另行记录这次同步**新增**的各段长度和 snapshot / update / none；新增是账本的子集，不再加进总数。一次没有增量的请求仍可能携带历史账本。

只记长度、分类和关联标识。本机脚本汇总最近 N 个请求的中位数和最大值。验收覆盖首次快照、后续增量、无变化及压缩后重发快照；逐请求核对分项之和等于同口径总数，百分比四舍五入后约 100%。

### 4.3 产出与验收

[原生请求占比与裁剪建议](context-sizes.md)记录了离线回放实测结果和复测方法。

- 一张占比表，写进本目录的 `context-sizes.md`。**只写比例，不写 token 数、花费、使用次数**（仓库是公开的）。
- 根据占比给出裁剪建议，候选项：
  - 可复用会话列表（现在最多 32 个，每个带最近片段）可考虑缩短默认展示，并保留按需查询。区分展示集合和宿主授权的可续做集合：缩短展示后，原有合资格会话仍应可查、可续做，在跑、排队和待决会话继续受原限制；
  - 系统提示词里按事故堆出来的规则合并或下沉到工具描述；
  - 台账里已结束很久的条目。
- 本阶段交付测量与建议。实际裁剪列入后续工作，另行评估 `continue` 和未在首屏展示的合资格会话。

## 5. 阶段三：任务完成的汇报不再挡住用户

### 5.1 问题

`runLongTaskClosureTurn` 经 `withManagerTurn` 占用唯一的轮次槽位，并且不接受 follower（`pet-dispatch-service.ts:1003` 的注释："without accepting steers"）。汇报轮在跑时，用户的消息要等它结束。任务越多，撞上的概率越高。

汇报轮和聊天轮不是同一种轮次：它用自己的提示和更窄的能力集（`closureHostActionKinds` 只有 `gatewayReply`，可带续做深度 `MAX_AUTONOMOUS_CONTINUATION_DEPTH = 3`），回复是草稿，由 notice router 统一发送。所以不能简单地让用户消息 steer 进去。

### 5.2 目标行为

1. **用户优先**：用户消息到达时，尚未开始的汇报轮让路；用户这一轮先跑。
2. **搭车**：用户轮开始时如果有待汇报的任务结果，仅领取与本轮目标、授权相符的结果，一起处理并提交回复。其他目标留在原路由队列，避免在无关对话中透露任务内容。
3. **空闲才单独汇报**：没有用户轮在跑、也没有用户消息在等时，才跑独立的汇报轮（行为同今天）。
4. **正在跑的汇报轮遇到用户消息**：不打断。让它跑完，但用户消息排在所有其他待处理汇报之前。

### 5.3 实现要求

- 动手前先写一页设计说明（放本目录 `closure-notice-design.md`），列清楚：
  - 汇报轮和聊天轮在提示、能力集、回复送达路径上的每一处差异；
  - "搭车"时这些差异怎么处理（特别是：回复目标是任务的 `completionTarget` 而不是当前消息来源时怎么办；续做决定 `PetLongTaskContinuationDecision` 在聊天轮里怎么表达）；
  - 现有 `pendingNotices` 供 IM 会话回顾离线通知，仅传 kind/title/body；`pet-notice-replay.ts` 在轮次开始时标记已回放。待处理的任务结束事件还需 taskId、attempt、终态、completionTarget 和稳定的送达标识。写清领取、续做决定、路由提交、送达回执与结算各由谁负责、何时持久化。
  - notice router 仍负责结果通知的发送。若同一条微信回复同时回答用户并报告任务，设计须指定唯一发送路径；模型失败、被取消、平台拒收或重启均可恢复。对“平台可能已接受但回执丢失”写明可用的幂等或对账依据。
- 让用户确认这页说明后再写代码。
- `pet-dispatch-service.ts` 已经 2498 行，上限 2500。任何改动都要先把调度相关代码拆到新文件（参照已拆出的 `pet-closure-turn.ts`、`pet-report-turn.ts`、`session-turn-scheduler.ts`）。不要抬上限。
- 改调度必须跑 `tests/mimi-chat-replay.test.ts`、`tests/mimi-bound-session-replay.test.ts`、`tests/mimi-restart-transcript-replay.test.ts` 和 `packages/desktop/src/main/pet` 全目录。

### 5.4 验收

- 测试：汇报排队中来了用户消息 → 用户轮先跑，且那一轮的上下文里带着待汇报结果；该结果只送达一次。
- 测试：汇报轮正在跑时来了用户消息 → 汇报轮结束后立刻跑用户轮，早于其他排队的汇报。
- 测试：搭车后模型失败、发送失败、接收回执前后重启；未完成结果仍可恢复，已确认回执不重发。交错两个不同目标，断言内容和收件人相符；成功续做只保留一次决定。
- 真机：派两个短任务，在它们完成前后连续发消息，Mimi 的回复不出现超过一次模型调用时长的额外等待。

## 6. 阶段四：统一收件箱与立刻启动（最大，最后做）

a、b 合为一个 PR，可直接实施。c 单独一个 PR，设计说明由用户确认后才进入实现。c 最大，又压在已到行数上限的 `pet-dispatch-service.ts` 上，不要让它拖住 a、b。

### 6a. 消除插话注册竞态

`requestChatRun` 在实际发出 `agent/run` 前就设置 `workerRunPending` 并放行 follower；`withNoticeTurn` 还可能等待 `gate.begin()`。run 到达 worker 后，`server-run-controls.ts` 先检查 `matchesActiveTurn(expectedClientMessageId)`，Engine 又要等活动循环注册才接受 steer。这两个窗口都要处理。

宿主按 sessionId 和 leader 的 clientMessageId 等待 worker 明确接收该轮，再提交 follower。对已接收而引擎尚未就绪的轮次，可按该轮身份暂存，注册后注入。保留 follower 自身的稳定 ID；取消、注册失败、worker 退出或上一轮迟到时，未消费的输入可撤回并按原 ID 排入正常轮。`resolveSteerOutcome` 目前把 unsteer.removed=false 当作已消费，暂存的清理必须能区分“已消费”和“未注入即撤销”。外部 executor 沿用其排队路径。

先用时序可控的测试覆盖 gate 尚未放行、worker 已接收但未注册、启动失败、取消和相邻两轮串号；核对每条输入恰好消费一次、附件归属正确。通过真实 worker 回放后删除 `STEER_REGISTRATION_*` 轮询。Bun 的 mock.module 会跨文件泄漏，真实 worker 的桌面测试用 node --test。

### 6b. follower 气泡显示已合并

`PetStateProvider.tsx` 已订阅 `steer_injected`，reducer 按消息 ID 清除 pending，`PetStateProvider.reload.test.tsx` 已覆盖重载。分别复现主页面和独立宠物窗口：leader 尚未结束时，事件一到就应显示已合并；仅排队的输入仍显示排队。复用现有事件，按复现结果修展示或订阅。验收包括重载后保持状态、重复事件只显示一个气泡。

2026-12-03 联验：在隔离的 Electron 应用中从独立宠物窗口提交首条消息，从主页面追加第二条。复现时，两个窗口收到同一个 run 的插话，均未显示“已合并”。原生 worker 用会话、run 请求和首条消息标识回执就绪。界面按当前 run 和追加消息自身的标识确认消费。两窗均在首轮结束前显示一次“已合并”，重载后仍各保留一个气泡。

从仓库根目录执行工作区和 Desktop 构建后，可复跑真实 stdio worker 与双窗口验收。两项使用隔离测试目录和本地模型服务。

```sh
node scripts/run-isolated-node-smoke.mjs --test packages/desktop/scripts/mimi-worker-steer.test.mjs
node scripts/run-isolated-node-smoke.mjs --private-keyring packages/desktop/scripts/e2e-mimi-steer-windows.mjs
```

### 6c. 派活立刻启动

动手前在本目录写 `immediate-launch-design.md`，经用户确认后再实现。设计至少回答四件事：

1. 工具在 worker 执行，启动由宿主 `startDelegation` 负责建长任务、路由和授权，再调 launcher。评估能否复用外部运行时 host-loopback，保持附件授权、原用户目标和会话权限。工具返回真实选择器时，明确同一轮如何获得继续操作它的授权。
2. 从第一次接受派活起使用稳定操作 ID。`delegationLaunchIds` 今天依赖本轮最终项数，不能原样用于即时启动。定义宿主持久化回执、回包丢失后的重放、旧 transcript 的兼容和运行结束时的去重。接受后重试只能取回原任务与会话。
3. 画出失败路径。现在启动失败会等待 `notifyClosed`，继而可能申请同一个 Mimi 汇报槽位。如果当前工具也在等待它返回，双方会互等。区分启动拒绝与启动后执行失败，前者及时回到工具，后者保留真实任务的完成通知。指定如何释放槽位、持久化失败并避免额外的失败回执轮或重复通知。
4. 由模型用参数选择追加、修正或取消；对在跑、排队、等待决定及外部运行时分别声明允许的操作和回退。修正须绑定将要接收 steer 的确切 run。明确同一会话有多个任务时事件如何按 runId/clientMessageId 归属，避免旧任务的结束事件结算新任务。阶段一的待派索引在新路径生效后退出，旧结果仍能安全回放。

验收：启动拒绝时当前轮能返回；已接受但工具回包丢失（含重启）只启动一次；同轮第二项不改变第一项的 ID；修正不会误入后继 run；回放不重复派活，微信确认仍只有一条。

## 7. 试跑与离线验证

`run-trial.sh <worktree> <modelConnectionId> <场景,场景> <遍数> <新输出.jsonl>` 用选定工作树的真实 Engine 和 Mimi preset 跑场景。输出路径相对调用目录解析，须使用新文件。基线和候选工作树分别构建 link、core、host、pet，使用同一版试跑脚本、相同连接和场景。根目录 mimi 回放还需要 coding、web、server、tui 和 chat。

- 启动脚本读取原 HOME 的 settings，只经匿名管道传入选中 OpenRouter 连接的模型、reasoning 与 key。Bun 在独立 HOME 和 TMPDIR 中运行，API key 只注入 provider 客户端；每次运行只清理自己的目录。输出留在仓库外，保留失败样本。
- `mimi-trial.ts` 保存完整最终派活清单，优先复数扩展，再读扩展单值和旧镜像；记录全部最终 Gateway 草稿、桌面文本、工具调用和前台模型步骤。插话在首次模型步骤开始 1.5 秒后排入；只有匹配的 `steer_injected` 发生且当时已有已接受的待派项，才算覆盖 §3 的窗口。记录的是模型提交的草稿，宿主的启动与平台送达由桌面测试和真机验收。
- `summarize.py` 由 runner 自动执行。也可手工执行 `python3 summarize.py --model ID --scenarios steer,steer-other-work --repeat 3 /tmp/r-candidate.jsonl`。它逐份核对样本身份、缺失和重复、插话覆盖、派活数量与归属及草稿数量。失败或未覆盖返回非零。输出 OK 只表示结构符合预期，仍须对照场景人工阅读完整 objective 和回复。无参数时可浏览同目录 r-\*.jsonl；旧格式仅用于回顾。
- 历史真实对照使用 OpenRouter 的 GPT、Kimi 与 DeepSeek 连接。地区限制或 provider 报错单列，不能计入成功样本。公开结论只写耗时、步骤数和验收结果，不提交原始 JSONL、凭据或 token 用量。
- 离线回归在已构建的工作树执行 `python3 verify-offline.py <worktree>`。使用临时假设置、脚本化模型响应和合成结果覆盖失败、并行清理、插话窗口及多派活，详见脚本中的用例。

## 8. 仓库约束（每个阶段都适用）

- `main` 受规则保护：推分支、开 PR、CI 全绿后用 merge commit 合入。不要直推，不要 squash 或 rebase。
- 主检出常有别的会话在并行改动：在独立 worktree 里做；只逐路径暂存属于本任务的文件，核对 `git diff --cached --name-only` 与实际内容。不要 `git add -A`，不要 `git stash`。
- 不要跑 `bun run format`（会重排全仓），只对改过的文件跑 prettier。
- 文件行数有上限（默认 1500；老文件各有取整上限，只降不升）。超了就拆文件，不要改上限数字。
- 测试分片已满（desktop、rest-server、core session）：新测试并入现有测试文件。
- 改了 core 之后，下游包的测试吃的是 core 的 `dist`，要先重建。
- 开 PR 前本地跑：`packages/core/src/index.exports.test.ts`、`packages/desktop/src/preload/ipc-contract.test.ts`、`tests/architecture-budgets.test.ts`、`packages/core/src/contracts.test.ts`、`bun run lint:baseline`。（2026-12-03 本地 `lint:baseline` 在未改动的 main 上也报 86 对 85，CI 上是通过的；以 CI 为准，但不要新增警告。）
- 改提示词会让线上第一轮缓存失效一次，属正常；不要为此把规则挪进每轮变化的上下文。
- 不要用正则解析给人看的文案来推导分支。

## 9. 顺序与依赖

1. PR 一交付本轮待派项的新增、替换、撤回、回复屏障处理与“先归线”提示，并执行离线回放和真实模型对照。
2. PR 二只测上下文构成，可与 PR 一并行。
3. PR 三先提交汇报调度设计，用户确认后在同一 PR 实现并验收。
4. PR 四包含 a、b，不依赖 c。
5. PR 五是 c：先提交即时启动设计，用户确认后在同一 PR 实现并验收。
