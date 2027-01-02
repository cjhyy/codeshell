# 团队运行与工作单：由 Host 保存和裁决

状态：A1（Host 记录、裁决、恢复和清理）、A2（读口和 session-client）、A3（三端切换）和 B1（Mimi 接入同一记录）已在本分支实施。基线是 `codex/session/team-runs` 的 `9b2e44ec9`，叠在未合并的 `bot-cross-client` 上，行号以此为准。标「推断」的地方没有直接读到证据，实施前先核实。

已定，不再讨论：

- 一次团队运行是 Host 目录库里的正式对象。成员、工作单、回报和步骤进度以 Host 为准，客户端只读投影，不再从会话文字推算。
- 团长和 Mimi 共用一种工作单记录和送达回执，是两个派单方。Mimi 仍管所有会话和微信等渠道，不并入团队，渠道行为不变。
- 替换一条路径时迁走调用方并删除旧代码。不用正则读英文句子。已有团队会话没有记录时显示「没有可核实的团队记录」，不能崩。

文中「Host」在桌面端指 desktop-host 工具进程，在网页端指 Hub 的 server 进程。

## 1. 现状链路

### 派单

1. 团队结构写在团长的 `state.json`：`sessionMessagePlan {members, steps, teamId, group}`（`core/src/types.ts:473`），首次接受输入时写入一次（`core/src/session/run-input-commit.ts:32-36`）。Host 在 `host/src/services/session-bots.ts:197` 的 `bindLaunch` 组装它，`:146` 的 `botRecipients` 按本轮 @ 缩小可派范围。
2. 步骤进度只在 worker 内存里：`stage / sent / pending / blocked`（`core/src/session/session-message-plan.ts:11-15`）。越序、重复和名单外派单在 `:116-130` 抛英文错误，`:132-133` 同步占位，防止并行工具调用抢跑。
3. 放行后到 `core/src/protocol/server.ts:1082`。发布消息前至少有两次等待 Host：核对目标工作区（`:1115`，仅启用 workspace bridge 时），核对后台运行设置（`core/src/protocol/session-message-delivery.ts:87`）。
4. `messageId` 在 worker 生成（`session-message-delivery.ts:70`），随后进入目标会话的**内存队列**（`:137`，队列在 `chat-session.ts:208`）。这条队列不是 Host 的持久队列。
5. 工具只返回英文句子。`ctx.toolCallId` 存在（`core/src/tool-system/context.ts:95`），但没有传给派单服务。

### 回报与唤醒

1. 成员结束后，`core/src/protocol/session-message-result.ts:57-88` 生成结果信封，`correlationId` 和 `workId` 都是 `messageId`。`completed` 且有轮次才算完成，中止算取消，其余算失败。
2. 信封存入 `sessions/<id>/pending-notifications.json`（`core/src/cli/agent-server-stdio.ts:173-188`），worker 重启后还在。成员运行到一半时 worker 退出，则不会产生信封。
3. 团长空闲后，`core/src/protocol/background-result-wakeup.ts:303-318` 先向 Host 申请运行，再开一轮 `background_wake`。
4. 计划按 `correlationId` 对上信封后才推进步骤（`session-message-plan.ts:65-97`）。所以「成员完成」和「团长收到」是两个时刻，**后者才放行下一步**。
5. 唤醒时如果内存计划已丢失，`core/src/engine/run-session-messages.ts:56-58` 直接返回，不给派单工具。worker 重启后，团长能看到结果，但不能继续派下一步。

### Host 现在知道什么

- 首次登记团长时，`session_bot_peers` 记下成员地址（`host/src/services/session-directory-state.ts:89`）。`session_meta_context` 记 `teamId` 和角色（`session-directory-schema.ts:75`）。
- 成员会话首次启动时，worker 发私有通知 `host/teamSessionCreated`（`agent-server-stdio.ts:577`）。桌面在 `desktop/src/main/desktop-host/host-worker.ts:223` 消费，Hub 在 `server/src/serve/headless-server.ts:551` 消费，都不转给客户端。
- Host 不知道派了几单、谁在做、到第几步。

### 界面原来怎么推算（A3 已删除）

`core/src/session/team-receipts.ts` 用正则读错误句子（`:23-36`）、「Reply to message …」（`:42`）和「Message … accepted by」（`:82-95`）。三端都依赖它。桌面 `renderer/messages/session/teamReceipts.ts:42` 的 `teamProgress` 再按派单顺序猜步骤（`:143`）。历史没加载全就不显示步骤（`:106`）。网页是 `web/src/hooks/useBotMessages.ts`、`web/app/BotWorkspace.tsx`、`web/app/hub-session/rows.ts`，手机是 `apps/mobile/src/work-turns.ts:63`、`apps/mobile/src/BotChats.tsx`。

### Mimi 的平行链路

- DelegateWork 进入 `pet/src/host/pet-long-task-coordinator.ts:312`，`:329` 先幂等建任务，`:374` 再启动。任务存 `long-tasks.json`（`pet/src/host/mimi-tasks.ts:36`），桌面上与目录服务同在工具进程（`desktop-host/utility.ts:339` 和 `:502`）。
- 每次派单有稳定标识 `pet-delegation:<hash>`（`pet/src/host/pet-work-delegation-host.ts:75`、`:240`）。原生会话走 `injectRun`（`:368`），外部运行时另走一条。送达结果不明时保留原状，不重发。
- 完成状态来自 worker 事件推导，不来自 ReportToMimi。后者是任意会话都能发的中途汇报（`desktop/src/main/shell/mimi-reports.ts:172-211`）。

## 2. 数据模型

`directory.sqlite` 规定新事实只加新表，不加新列（`session-directory-schema.ts:15-21`），建表语句幂等，开库时执行（`:189`）。因此不需要版本迁移，只追加三张表：

```sql
CREATE TABLE IF NOT EXISTS team_runs (
  teamId TEXT PRIMARY KEY,
  sessionId TEXT NOT NULL, incarnation TEXT NOT NULL,  -- 团长
  projectId TEXT NOT NULL,
  groupJson TEXT NOT NULL,      -- 首次登记时的 botGroup，公开字段
  round INTEGER NOT NULL,       -- 从 1 开始
  allowedJson TEXT,             -- 最近一次用户输入允许的成员位置；NULL 表示全员
  repliedAt INTEGER,            -- 本轮回报收齐后团长给出答复的时间
  version INTEGER NOT NULL,     -- 每次变化加一，供客户端刷新
  createdAt INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS team_run_lead ON team_runs(sessionId, incarnation);

CREATE TABLE IF NOT EXISTS team_run_members (
  teamId TEXT NOT NULL, position INTEGER NOT NULL,     -- 与 group.roster 同序，0 是团长
  memberId TEXT NOT NULL, profileName TEXT NOT NULL,
  PRIMARY KEY(teamId, position), UNIQUE(teamId, memberId)
);

CREATE TABLE IF NOT EXISTS work_orders (
  messageId TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,         -- 'team_lead' | 'mimi'
  sourceSessionId TEXT NOT NULL, sourceRunId TEXT, toolCallId TEXT,
  targetSessionId TEXT NOT NULL, targetRunId TEXT,
  teamId TEXT, round INTEGER, step INTEGER,            -- 仅团队单；step 从 0 开始
  status TEXT NOT NULL, reason TEXT,
  workerEpoch TEXT,             -- Host 进程标记 + 随机值 + worker 代次
  createdAt INTEGER NOT NULL, queuedAt INTEGER, startedAt INTEGER,
  finishedAt INTEGER, reportedAt INTEGER
);
CREATE INDEX IF NOT EXISTS work_order_team ON work_orders(teamId, round, createdAt);
CREATE INDEX IF NOT EXISTS work_order_source ON work_orders(sourceSessionId);
CREATE INDEX IF NOT EXISTS work_order_target ON work_orders(targetSessionId, status);
```

不存消息正文、错误原文、路径和模型。正文仍在会话条目里，用 `toolCallId` 和 `messageId` 对应。

与已有数据的关系：

- `sessionMessagePlan` 留在 `state.json`，仍是启动时的固定定义和 worker 判断「这是团队会话」的依据。`team_runs` 在团长**首次登记**时由它生成，与 `registerBotPeers` 同一事务，以后不从文件重建。
- 成员是否首次启动、删除后能否复用，仍由 `session_bot_peers` 判断，新表不复制 `firstIncarnation`。
- 已登记的旧团长没有 `team_runs` 行，这就是「没有可核实的团队记录」，不补造。旧团队仍可看历史、发消息，但团长不能再派单，提示重新发起群聊。
- 删除团长时清掉三张表中该团队的行；非团队单随来源或目标会话删除。`session-cleanup.ts:10` 的清单只处理以 `sessionId` 为键的表，其余要显式删除。修复损坏目录库时会通用复制所有表（`session-directory-salvage.ts:55`）。若三张表中有一张没能读全，就三张都清空：缺了一张单的记录会让团长把同一份工作再派一次。用户接受历史恢复检查点后，团长的登记身份会改变，该团队同样变为没有可核实的记录。

### 状态

| 状态 | 准确含义 |
| --- | --- |
| `accepted` | Host 已裁决通过并写入，尚未确认送入目标会话 |
| `queued` | 已进入目标会话的 worker 队列 |
| `started` | 目标运行已发出 `session_started`，有 `targetRunId` |
| `completed` | 目标运行正常结束且至少有一轮；不代表结论正确 |
| `failed` | 已放行，但启动或运行失败，或无法再确认结果 |
| `cancelled` | 用户停止或来源撤销 |
| `refused` | 确认没有送达 |

`reportedAt` 是团长真正收到结果的时间，不是状态。原因只用枚举：

- **拒绝，不阻塞本轮**：`team_unverified`、`outside_team`、`not_allowed`、`not_in_step`、`already_sent`、`awaiting_reply`、`step_member_unavailable`、`round_blocked`、`steps_finished`。其中 `step_member_unavailable` 指本步有成员不在本轮名单里；原设计漏了这一种，现有代码会单独拒绝，且不阻塞本轮。`team_unverified` 没有团队可挂，只返回给模型，不写入。
- **拒绝，阻塞本轮**：`member_unavailable`、`admission_refused`。这两种发生在放行之后、送达之前，与现在路由出错即阻塞一致（`session-message-plan.ts:157-159`）。
- **失败**：`start_failed`、`run_failed`、`no_reply`、`worker_lost`。**取消**：`stopped`、`source_cancelled`。

「当前步骤」「是否阻塞」「回报是否收齐」都从本轮工作单计算，不另存，避免出现第二份进度。

## 3. 谁写、何时写

### 裁决放在 Host（推荐）

worker 必须在一次工具调用内拒绝越序派单。这不要求裁决在 worker 里，因为派单在发布前本来就要等 Host 回答，再加一次等待仍在同一次工具调用内。

| 方案 | 结果 |
| --- | --- |
| **Host 裁决** | 一个 SQLite 事务完成检查和占位，并行调用自然排队；worker 重启后不用恢复状态 |
| worker 裁决，启动时从 Host 恢复 | 省一次本机往返，但要维护恢复、对账和两份状态冲突，也不符合「以 Host 为准」 |

新增一个经现有回环通道（`server.ts:3997` 的 `requestHostLoopback`）的动作 `session.workOrder`：

1. 派单适配层先生成 `messageId`，带上 `toolCallId`、来源运行、目标、本轮允许名单和已经收到的 `messageId` 列表。
2. Host 在一个事务里登记「已收到」，必要时开新一轮，检查成员、步骤、@ 范围和未完成工作，写入 `accepted` 或 `refused`，返回结构化结果。
3. worker 收到 `refused` 就让工具失败，给模型的英文提示由原因码生成。Host 没回答、超时或回答无法识别时一律不发送。

裁决规则写成 core 里的纯函数，Host 在事务中调用，测试用内存实现调用同一个函数。独立终端 Host 没有团队目录，遇到团队计划时拒绝派单。

`SessionMessagePlan` 的游标随之删除。worker 只留两件事：记住正在路由的调用数，以便 `leadOnly` 整步派完后停下等回报；把 Host 返回的进度写成给模型的步骤提示。

目标不在本轮授权名单时，检查在路由之前（`engine-workspace-authority.ts` 的 `send`）。这一处也要经同一动作记为 `not_allowed`，否则界面仍得读错误文字。

### 轮次

沿用现在 `isActive` 的含义：固定步骤全部完成或本轮已阻塞后，下一次用户输入的首个派单开新一轮，否则继续当前轮。唯一改动在自由群聊：本轮没有未完成工作时，新的用户输入也开新一轮，否则「回报收齐」会一直累计历史。自动唤醒不开新轮。

### 状态写入

| 时刻 | 发起 | 通道 | 写入 |
| --- | --- | --- | --- |
| 派单前 | 来源 worker | 回环 `session.workOrder` | `accepted` / `refused` |
| 放行后、送达前出错 | worker | 私有通知 `host/workOrder` | `refused` 和原因；无法确认时为 `failed/start_failed` |
| 进入目标队列 | worker | 同上 | `queued` |
| 目标启动 | worker，与创建证明同处 | 同上 | `started`、`targetRunId` |
| 成员向团长提问、问题了结 | worker 的 `TeamCoordination` | 同上，`asked` / `answered` | 增删 `work_order_questions` 中的一行，见 `team-coordination.md` |
| 目标结束 | worker 的 `finish` | 同上 | 终态和原因 |
| 团长收到结果 | worker，确认投递时 | 同上；下次派单再带一遍 | `reportedAt` |
| 团长答复 | worker，团长运行正常结束且有正文 | 同上 | 回报已收齐且无未完成单时写 `repliedAt` |
| worker 退出 | Host | `workerExited(generation)`（`host-worker.ts:188`）、Hub `onExit`（`headless-server.ts:811`） | 该代次未完成单改为 `failed/worker_lost` |
| Host 启动 | Host | 开库后扫描 | 旧启动标识的未完成单同上 |

`host/workOrder` 与 `host/teamSessionCreated` 同级：只在 Host 消费，格式不对也丢弃，不转发给任何客户端。

- **幂等键**是 `messageId`。重复裁决返回原结果；同一 `messageId` 内容不同则拒绝。重复通知无效果。
- **只前进**：`accepted → queued → started → 终态`，`refused` 只能来自裁决或 `accepted`。允许跳级，缺的时间留空。迟到的较早事件只补时间，不倒退状态。
- **终态不改**，只有一个例外：`worker_lost` 可以被同一 `messageId` 的真实结果更正。结果可能已写进收件文件，但通知没来得及发出，所以恢复的信封投递时要再报一次终态。
- **核对来源**：通知里的来源、目标必须与已写入的行一致，代次必须是当前 worker。唯一不查代次的是上面的补报。
- 不自动重发任何工作单。
- **先撤销、后裁决**：团长停止时 Host 可能还没回答。worker 会补报这张单已取消；Host 若还没见过这个 `messageId`，就先写一行 `cancelled/source_cancelled`，迟到的裁决不能再放行它。

实施时补充的四点：

- **新一轮的判断**用团长运行的 `sourceRunId`：同一次用户输入里，本轮结束后再派单仍是「已完成」或「已阻塞」，不会自己开新一轮。
- **@ 范围**另有一个私有事件 `scope`。用户新发一条只 @ 部分成员的消息、但没有派单时，之后的自动唤醒也不能派给被排除的成员。这是现有行为，原来靠内存里的候选名单，现在记在 `allowedJson`。唤醒只能在它之内再缩小，用户输入里的派单会重新设定它。
- **Host 是否已退出**按 `workerEpoch` 里的进程标记判断。只有确认已退出才改成 `worker_lost`；仍在运行或无法确认的不动，避免两个 Host 同时打开目录时误判。
- **合并同一步的回报**：只和团长聊时，同一步全部派出后，先完成的回报留在团长收件箱，收齐后只唤醒一次。是否等待由 Host 按工作单判断，随 `session.backgroundRun` 的回答返回 `team.wait`，此时不写 `reportedAt`。失败、取消、工作进程丢失，或夹有其他通知时照常唤醒。

重启之后：

- **worker 重启**：未完成单变成 `worker_lost`，本轮阻塞，成员已完成的单不受影响。团长被唤醒时，现有 `session.backgroundRun` 的回答附带团队进度和重新核对过的可派名单，因此可以继续下一步。
- **Host 重启**：桌面 worker 随之结束，处理相同。依据是 worker 在标准输入断开后自行退出（`core/src/cli/graceful-shutdown.test.ts` 已有测试）；新 Host 也不接受旧 `workerEpoch` 的裁决和通知。
- **worker 丢失时不自动唤醒团长**。群聊显示谁中断了，用户发下一条消息开新一轮。

## 4. 读口

扩展现有 `session-v2/sessions/bots`，增加 `kind: "run"`（与 `catalog`、`group` 并列，见 `core/src/session/bot-conversation.ts:93`），不新增方法：

```ts
// 请求
{ kind: "run", hostId, projectId, sessionId, before?: string }
// 回答
{ kind: "run", hostId, projectId, sessionId, teamId,
  run: null | {
    version, round,
    phase: "idle" | "working" | "reports_complete" | "replied" | "blocked",
    steps?: { total, finished },
    members: [{ profileName, state: "idle"|"queued"|"running"|"waiting"|"finished"|"reported"|"failed"|"cancelled"|"unavailable" }],
    orders: [{ messageId, turnId?, toolCallId?, member?, round, step?, status, reason?,
               createdAt, startedAt?, askedAt?, finishedAt?, reportedAt? }],
    before?: string } }
```

- `run: null` 表示没有可核实的记录，不是错误。
- `members` 按名册顺序，不含团长。状态取该成员本轮最后一张已放行的单；`finished` 表示成员已完成、团长还没收到，收到后才是 `reported`。
- `orders` 从新到旧：先是本轮全部，再是较早的，每页最多 200 条。`before` 是上一页最后一张单的 `messageId`，用它继续读更早的；新增工作单不影响翻页。
- 派单条目：已核实，顶层工具条目的 `itemId` 等于 `toolCallId`，经 CallTool 转发的也一样。但条目 id 只在一轮内唯一，有的供应商会重复使用，所以工作单另带 `turnId`（团长运行的 id），界面用 `turnId` 加 `toolCallId` 定位。测试在 `core/src/protocol/session-workflow.integration.test.ts`。
- 回报条目的 `agentId` 就是 `messageId`。成员在工具调用内就完成时没有单独的回报条目。
- 团长派给名册以外的会话时，`member` 缺省，不透露那个会话是谁。
- `blocked` 优先于 `replied`：团长说明失败原因后，本轮仍显示为阻塞。
- **刷新**不加新通知。Host 队列已有做法：队列版本变化时重发同一行，旧客户端不受影响（`session-directory-subscriptions.ts:254-257`）。团队 `version` 用同样方式触发团长行更新，客户端收到后重读 `run`。

### 授权

- 与 `group` 走同一检查：项目授权、团长可见、范围未变（`session-directory-service.ts:360-377`）。能力仍跟随 `sessions/list` 授权（`session-v2.ts:831`）。
- 读取途中授权范围有变化时，`run` 按最新授权重读，最多三次，仍在变就回可重试的忙，与会话列表一致；项目或团长真的失去授权才回拒绝。别的会话显示或隐藏也会改变范围，按撤权处理会让客户端误清已知进度。
- 遵守 `bot-conversation.ts` 中 `botGroup` 的公开规则：不含成员会话 id、私有提示、凭据、模型和路径。成员只用 `profileName`；打开成员会话仍靠目录里已授权的行。
- 配对设备可以看进度、成员状态和原因码。它看不到的成员标为 `unavailable`，不给该成员的状态细节，`orders` 里也不含该成员的单；本轮阶段和步骤数仍按全队计算。归档或删除的成员同样处理。已启动、尚未登记的成员还没有可隐藏的会话，照常显示。
- `leadOnly` 不改变可读范围，只影响代答和等待。代答授权继续用 `relayFor`，不能凭 `run` 获得。带请求编号时，Host 用派单的 `targetRunId` 核对，见 [team-coordination.md](team-coordination.md) 的「转交成员的审批和提问」。

### session-client

`SessionClient.teamRun(row, before?)` 校验 `hostId`、`projectId`、`teamId`，与 `botGroup` 同一套路。`TeamRunWatch` 随目录更新重读：已知值先显示，刷新失败不清空，失去团长的访问权才清空。收到团长行、有成员被移除，或有成员不可见而同队成员行出现时重读；没有目录推送的连接每 5 秒重读一次。Host 不认识 `kind: "run"` 时按 `null` 处理；同一连接答过一次之后，同样的错误码算读取失败。

`tests/fixtures/session-v3.schema.json` 在 A2 按 `session-v2.ts` 末尾注释中的命令重新生成一次。引用编号会整体后移，展开引用后核对，差异只含 `kind: "run"`。

## 5. 分阶段交付

A1、A2、A3、B1 依次合并，每阶段可单独上线。测试统一用 `node scripts/run-bun-test-shard.mjs --timeout 30000 <files>`。规模是估计，含测试。

### A1 Host 记录与裁决（约 22 个文件，1,300–1,600 行）

- **改动**：新增 `core/src/session/work-order.ts`（类型、原因码、裁决函数）和 `host/src/services/session-work-orders.ts`（事务、恢复、清理）。接线涉及 `session-directory-schema.ts`、`session-directory-state.ts`、`session-cleanup.ts`、`run-session-messages.ts`、`session-message-delivery.ts`、`session-message-result.ts`、`agent-server-stdio.ts`、桌面 Main 与 `host-worker.ts`、Hub 的 `headless-server.ts` 与 `hub-run-settings.ts`。
- **删除**：`SessionMessagePlan` 的内存游标和英文拒绝句。拒绝提示改由原因码生成时，旧界面仍靠原句识别，所以 A1 保持原句逐字不变，A3 再放开。
- **测试**：裁决函数表格测试；存储测试（并行派同一人只成功一次、重复和迟到事件、跨重启、清理、损坏修复）；在 `core/src/protocol/session-workflow.integration.test.ts` 用脚本模型跑「两步、越序被拒、重启后继续第二步」；Hub 和桌面各一条接线测试。 **验收**：三端界面无变化；杀掉 worker 后，已完成第一步的团队能继续第二步；成员运行中杀掉 worker，该单变为 `worker_lost`，没有重发。

### A2 读口（约 12 个文件，600–800 行）

- **改动**：`bot-conversation.ts`、`session-directory-query.ts`、`session-directory-service.ts`、`session-directory-subscriptions.ts`、`session-client`，以及 schema 快照。
- **测试**：授权撤回、项目范围变化、看不到的成员、旧团队返回 `null`、`version` 变化触发一次更新、序列化结果中不出现成员会话 id 和路径。 **验收**：桌面、网页和配对手机读同一团队得到相同进度。

### A3 三端切换（已实施）

- **改动**：桌面 `TeamExchange.tsx`、`SessionMessages.tsx`、`Turn.tsx`、`BackgroundTasks.tsx`、`digital-humans/teamChat.ts`；网页 `useBotMessages.ts`、`BotWorkspace.tsx`、`hub-session/rows.ts`；手机 `BotChats.tsx`、`work-turns.ts`。
- **删除**：`core/src/session/team-receipts.ts` 及其导出、桌面 `teamReceipts.ts`、`TeamProgressSource.tsx` 和对应测试。
- **即时完成**的回复目前夹在工具结果的英文句子里。直接原样显示工具结果，不解析。
- **测试**：改写现有界面测试，改喂 `run` 投影；覆盖历史未加载全、断线保留旧值、旧团队。 **验收**：`rg "teamExchange|Reply to message"` 在客户端无结果；只加载最后一页历史时步骤仍正确；旧团队会话能打开，派单按普通工具记录显示。
- 同步更新 `session-role-workflow.md`、`team-conversation.md` 和 `session-bot-clients.md` 中「进度不跨进程保存」的说明。
- **实施结果**：三端共用的换算在 `packages/session-client/src/team-view.ts`（`teamEntries`、`teamProgress`、`memberDelivery`、原因码对照表）。网页和手机的文案共用 `packages/web/src/lib/teamWords.ts`，桌面用自己的 i18n。桌面和网页各有一个 `useTeamRun`，只跟随当前打开的群，手机沿用网页的那个。
- **与原设计的差异**：
  - `Turn.tsx` 不用改。派单与回报的识别集中在桌面的 `groupEntries.ts`。
  - 派单卡片随工作单变化，会从「已派发」变为执行中、已回报等。成员已完成但团长还没收到时单独显示。
  - 本轮进度保留到下一次派单，不再因为用户发了新消息就消失。只和团长聊时，回报数在团长收到后才增加。
  - 网页和手机原来没有进度，现在在群资料里显示一行进度。
  - 桌面顶部的待处理、运行中和新回复数量仍来自会话目录，它们用于审批和跳转，本来就不读消息文字。
  - 拒绝派单的英文句子只给模型看，内容没有改。

### B1 Mimi 接入同一记录（已实施）

- **写入口**：`SessionWorkOrders.direct`（`session-work-orders.ts`）供团队以外的派单方使用，当前只有 `issuer='mimi'`。它能开单、推进，也能按 `messageId`、目标会话或「未完成」读取，每次一个事务，`teamId / round / step` 为空，不做裁决。同一 `messageId` 来源或目标不同就拒绝，不发送。两边各自核对 `issuer`，团队的裁决、通知和收件都动不了 Mimi 单，反过来也一样。worker 退出和 Host 启动的 `worker_lost` 扫描仍只管团队单。
- **端口**：`PetWorkOrderPort {open, advance, unfinished}` 定义在 `pet/src/host/pet-work-orders.ts`，由 `HostedMimiTasks` 的最后一个参数注入。桌面实现是 `desktop-host/mimi-work-orders.ts`，在 `utility.ts` 接到目录所在的存储线程，来源会话是 Mimi 自己的会话。没有端口的 Host 照常派活，只是不记录；端口写入失败也不影响派活，只记日志。
- **写入位置**：与原设计不同，`accepted` 不在 `pet-work-delegation-host.ts` 里写。那个类在桌面 Main 中运行，而任务记录和目录库都在工具进程。所有首次派活、续办和重试都经过同一个 `launcher.start`，所以在工具进程里包住它：先开单，再交给 Main。其余状态由 `PetLongTaskStore` 每次提交后的转换得出，原生会话和外部运行时走同一条路。

| 任务记录的变化 | 工作单 |
| --- | --- |
| 派活前 | `accepted` |
| launcher 明确拒绝 | `refused/admission_refused` |
| 送达结果不明 | 保持 `accepted`，不重发 |
| worker 已接受，还没有运行 id | `queued` |
| 绑定运行 id（外部运行时为其回执） | `started` 和 `targetRunId` |
| 等待后台结果 | 保持 `started`，后台结果唤醒的运行仍属于这张单 |
| 运行正常结束 | `completed`；目标未核实、额度用完、模型拒答时任务是「中断」，单仍是 `completed`，与团队单含义相同 |
| 运行出错，或 Goal 轮次用尽 | `failed/run_failed` |
| 用户停止、暂停、取消 | `cancelled/stopped`；重试前撤回未确认的输入是 `cancelled/source_cancelled` |
| 运行没有报告结束（worker 断开等） | `failed/worker_lost`，真实结果到达后更正 |

- **续办和重试的编号**：每次送达都是新单，`messageId` 是 `pet-delegation:` 加派活标识的哈希，即目标会话收到的 `clientMessageId`。首次派活用原标识，重试用 `<原标识>:retry:<第几次>`，续办用 `<原标识>:resume:<任务版本号>`。次数和版本号先写入 `long-tasks.json` 再派活，所以同一次尝试编号不变，不同尝试不会相同。Mimi 收尾后另起的后续工作是新的派活标识，也是新单。例外：恢复会话里仍存在的暂停 Goal 时，Mimi 只改 Goal 状态，没有发送输入，因此没有新单，旧单也不改。
- **重启补写**：Mimi 任务恢复后，读一次未完成的 Mimi 单，按对应任务的现状补上终态。任务还在进行的不动；任务已不在列表里的，`accepted` 保持原样，其余改为 `worker_lost`。
- **ReportToMimi** 不经过任务转换，不改变工作单状态。`reportedAt` 对 Mimi 单留空，结果是否告知用户仍由 `long-tasks.json` 的收尾记录负责。
- **清理**：沿用 `purgeWorkOrders`，来源或目标会话删除时一并删除，已有测试。

**删除的字段：无。** 逐个核对后，任务记录里没有纯重复的送达字段。共同原因有二：没有端口的 Host 只有任务记录可用；端口写入失败时，是否重发也不能依赖工作单。

| 字段 | 与工作单的重叠 | 保留原因 |
| --- | --- | --- |
| `clientMessageId` | `messageId` | 匹配事件、撤回输入和拒收旧尝试的依据；任务只存当前一次，也用于旁观的会话 |
| `runId` | `targetRunId` | 匹配事件和停止；后台唤醒后会换成新的运行，工作单只记第一次 |
| `backgroundRunId` | 无 | 区分后台唤醒的运行和新输入 |
| `launchTurnId` | 首单的 `targetRunId` | 重复派活时重放外部运行时的原始回执，续办后 `runId` 已被替换 |
| `submissionPending` | 状态为 `accepted` | 决定能否重发，必须与任务状态一起落盘；界面和微信回复也读它 |
| `startedAt` | `queuedAt / startedAt` | 判断旧的会话状态是否属于本次尝试；重试会清空它 |
| `launchDigest` | 无 | 判断重复请求内容是否相同，工作单不存正文 |
| `queuedInputVersion` | 无 | 排队输入的修改版本 |
| `closureRecordedAt`、`closureClaim`、`closureDecision` | 无 | 渠道通知去重 |

### B2 派单改走 Host 持久队列（建议暂缓，估计 30 个以上文件、2,000 行以上）

好处是 worker 退出后未启动的工作还在，且与用户排队消息统一排序。但现有队列以已登录的人为前提：认领要核对原提交人、授权和连接（`host/src/services/session-turn-queue.ts`）。会话派单没有这些身份，需要新的提交者类型、权限上限、停止规则、未创建成员的首启证明和与用户消息的排序规则。这会动到所有会话的发送路径。

A1 已让中断可见且不重发。等有实际的丢单反馈再做，并单独写方案。

## 6. 风险与未决

| 风险 | 处理 |
| --- | --- |
| 团长首轮很快派单，登记还没落库。登记由私有通知触发，与回环请求是两条路 | `session.workOrder` 先等该会话正在进行的登记；有界等待后仍无记录则 `team_unverified`。A1 必须有这条竞态测试 |
| 回环经 Main，通知直达工具进程，次序不同 | 通知在裁决回答之后才发；「已收到」随下次派单再带一遍，不依赖通知先到 |
| 结果已写入收件文件，但终态通知未发出 | 恢复投递时按 `messageId` 补报 |
| worker 写 `state.json`，Host 同时读 | 只在首次登记读一次计划，之后以库为准 |
| 成员会话同时有用户排队消息和派单，分属两条队列 | 现状如此，本次不改变顺序；`queued` 只表示进入 worker 队列 |
| 多个进程打开同一目录库时，启动扫描误判别人的工作 | 扫描前确认旧 Host 进程已退出；无法确认就保持原状 |
| 给派单补 `clientMessageId` 会影响 Mimi 判断运行来源（`pet/src/host/session-outcome.ts:357-390`） | 不补，用 `targetRunId` 关联 |
| 文件接近上限：`utility.ts` 1500、`session-v2-directory.ts` 1478、`long-task.ts` 1497、`pet-long-task-coordinator.ts` 1477；`headless-server.ts` 和 `server.ts` 也接近各自上限 | 新逻辑放新文件；接线前先搬出等量代码，不提高上限 |
| 基线分支仍在修改 | A1 开工前重新核对第 1 节行号，先合并基线再切 A3 |

外部运行时成员目前不能进群（`session-bots.ts:210-211`），本方案不放开。表结构不依赖运行时类型，以后放开时需要新的状态来源。

需要负责人确认一项：**成员因 worker 退出而中断时，是否自动唤醒团长去说明情况？** 建议不唤醒，只在群聊显示中断。自动唤醒会在用户不知情时再花一次模型调用，团长也可能重派已经产生副作用的工作。A1 按此实施，以后改动只涉及退出处理。
