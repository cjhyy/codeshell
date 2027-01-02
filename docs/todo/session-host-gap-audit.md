# 各端会话逻辑归属核查与补齐要求

核查基线为 2026-12-30 的 `main`（`220c9afe6`）。本文补充[聊天需求](chat-content-design.md)和[会话架构](../session-architecture.md)。下文的现状来自源码与现有测试，P0、P1 和验收场景是后续要求。

**2026-12-31 补充。** [三项聊天问题与复现证据](chat-continuity-cases.md)将 H05 中的主动切换模型误报冲突提前到 P0，另有两项 P0 问题需要补齐。主会话摘要只留最后一段，手机无法打开 Web 已能读取的部分交付文件。用户上传、助手交付、Mimi 转述与项目文件列表按 C50–C60 分开核对。其余能力解析仍按原计划推进。

[Web 与原生手机对照](web-mobile-parity.md)继续核查具体操作能否在手机上完成。工作会话的历史管理、全文补取和压缩走所属 Host。账号聊天的停止、附件和模型管理走账号服务。进入云项目后先定位所属 Host，再恢复原会话。三条路径分别验收。

**换端时优先解决的三个问题**是 Web 发起的 Hub 会话在桌面云端入口可能只能读、停止请求发出后各端掌握的结果不同、配对端提交审批后可能先看不到待办。另一个容易误解的行为是，工作会话的队列已经写到 Host，轮到它时仍可能要等提交端回来。

## 1. 先确认谁拥有这条会话

以会话目录的 `hostId + sessionId` 定位原会话，再校验当前主体、授权和目标轮次。中继的 `hostId` 只用于设备连接和授权，`environmentId` 标识数据目录，Runtime 表示执行引擎。跨端对照要使用同一条会话，不按同名项目、模型或标题合并。不同 Host 不互抄数据，TUI 本地进程也可以是 Host。

| 入口 | 已经共用的部分 | 仍要追到的边界 |
| --- | --- | --- |
| 桌面本地、配对手机和配对 Web | [桌面入口](../../packages/desktop/src/main/desktop-host/session-v2-methods.ts)和[配对入口](../../packages/desktop/src/main/mobile-remote/session-v2-input.ts)均调用 [submitSessionInput](../../packages/host/src/services/session-input-submission.ts) | 配对端保留设备授权。比较停止、审批、设置与队列派发 |
| Web Hub、桌面云端项目 | [Hub 输入派发](../../packages/server/src/serve/hub-input-dispatch.ts)使用同一提交服务。[Web Hub](../../packages/web/app/hub-session/link.ts)已通过 Session Client 提交 | 桌面云端有独立写入路径。Web 的非 Hub 兼容连接要另测 |
| TUI | [REPL](../../packages/tui/src/cli/commands/repl.ts)经[本地客户端](../../packages/session-client/src/local.ts)连接[进程内 Host](../../packages/host/src/services/session-local.ts) | 终端界面仍决定一部分中断和待发行为 |
| IM、自动化、面板任务 | 有各自的身份、触发条件和 Worker 适配 | 区分进入已有工作会话的操作、独立任务和引擎内部调用 |

已登记会话的[目录写入](../../packages/host/src/services/session-directory-writes.ts)、[审批裁决](../../packages/host/src/services/session-approvals.ts)、[原生快聊](../../packages/host/src/services/session-quick-chat-service.ts)和[运行时控制](../../packages/host/src/services/session-runtime.ts)已有共享服务。继续复用这些入口。仅凭 `session-v2/*` 的名字、适配器位于桌面包、或[入口清单](../../scripts/session-entry-points.json)里出现 `agent/*`，都不能判定客户端另管了一套会话。

## 2. P0 先让同一操作有可核对的结果

### H01 在桌面继续 Web 发起的云端会话

**现状。** [CloudProjectRuntime](../../packages/desktop/src/renderer/runtime/CloudProjectRuntime.ts) 的 `send` 仍调 `agent/run`，停止和答复也直接走旧命令。它用本地 `submissions` 追踪未决输入。Web 先用新协议写入后，`inputProtocol = session-v2` 会使该入口进入 `webOnly`。[服务端](../../packages/server/src/serve/headless-server.ts)禁止旧协议混写，[现有测试](../../packages/desktop/src/renderer/runtime/CloudProjectRuntime.test.ts)明确覆盖只读保护。

**要求。** 桌面云端复用 Hub 的提交、停止、审批认领和按原请求查回执能力。由 Session Client 封装，避免把 Web 页面控制器搬进桌面。迁移完成前保留保护和本地草稿。迁移后，有写权限者可续聊，未授权或旧服务能力不足时说明原因。附件、未决输入和原请求标识随重连核对，超时不得改走旧协议重发。

### H02 停止必须针对原轮次

**本轮进展。** 桌面本地、配对手机、配对网页和 Hub 在已有工作会话按轮次停止。配对 Host 区分受理、过期、拒绝和未确认，终端等待执行结束才释放输入锁。旧协议、账号设备控制和 CLI 房间仍有自己的停止入口。下述原始问题用于回归。见[跨端控制验收](session-host-controls.md)。

- **手机与配对 Web。** [stopRun](../../packages/web/src/hooks/useRemoteApp.ts)只在末轮为 `inProgress` 时附带 `expectedRunId`。[配对适配器](../../packages/desktop/src/main/mobile-remote/session-runtime.ts)对原生停止投递取消消息后即返回。[外部引擎停止](../../packages/desktop/src/main/mobile-remote/external-runtime-commands.ts)遇到轮次不符或已无运行可直接返回。控制调用完成不足以证明目标已停止。
- **Web Hub。** [Hub 连接](../../packages/web/app/hub-session/link.ts)同样有条件地传轮次，但会检查控制失败和 `stopped: false`。各入口都应能区分投递成功与实际停止。
- **TUI。** [App](../../packages/tui/src/ui/App.tsx) 的 Esc 和取消全部会先调用 `queryGuard.forceEnd`、处理流式正文和草稿，再等待取消结果。失败提示不能代替查询原轮次。
- **要求。** 运行中绑定原轮次，尚在接收阶段绑定原输入。缺少目标先刷新，禁止把迟到的停止转给下一轮。Host 区分已受理、目标已结束或已变化、拒绝、结果待查。客户端可立即停动画，只有终态事件或快照能确认已停止。TUI 不得仅靠本地释放输入锁派发后续任务。

### H03 审批提交后能找回处理结果

**本轮进展。** 配对端将已提交卡片锁为等待确认，重连后按主机重放恢复，过期错误只处理原路由。终端权限确认也保留到提交完成。跨 Host 按操作号长期查询审批结果、Hub 认领租约和 CLI 房间的恢复协议仍需分别核对。下述原始问题用于回归。见[跨端控制验收](session-host-controls.md)。

- **桌面本地和 TUI。** [桌面控制器](../../packages/desktop/src/renderer/app/useRunController.ts)等主进程接受决定后再移除待办，聊天和活动页共用同一次提交。[TUI 权限弹窗](../../packages/tui/src/ui/App.tsx)先调用 `onQuestionResolved` 移除本地请求，再异步提交，失败时追加提示。
- **配对手机和 Web。** [respondApproval](../../packages/web/src/hooks/useRemoteApp.ts) 在普通审批发到连接后先收起卡片并记为已提交，异步答题会继续等确认。CLI 房间另有答复记录。[Hub 控制器](../../packages/web/app/useHubController.tsx)维护待决操作，[Hub 租约](../../packages/server/src/hub/approval-lease.ts)与[配对校验](../../packages/desktop/src/main/mobile-remote/handle-client-event.ts)各自保护可答范围。

**要求。** Session Client 按原会话、请求和代次关联提交及恢复结果。面板可收起，未确认时仍能找到「已提交，等待确认」。断线后重取待办与处理结果，另一端已处理、请求过期、租约丢失或拒绝要能区分。只有当前仍可答的请求恢复按钮。保留电脑专属确认和私有快聊的可见性限制。

## 3. P1 收拢仍由入口决定的行为

### H04 队列的存储和派发分开验收

**2027-01-02 更新。** 下表记录迁移前的核查。已登记工作会话中的新待发项，包括引导和全部引导后的消息，改由[Host 派发](session-host-dispatch.md)。桌面、手机与 Web 无需保持原视图在线。旧队列的兼容领取、桌面轮中追加、未登记的草稿、TUI 和 CLI 房间仍需分别看待。外部引擎在桌面新启动时仍要求有授权窗口。

[工作队列](../../packages/host/src/services/session-turn-queue.ts)已经保存顺序、暂停和领取状态，校验提交者、队首、Goal 与领取凭证。以下三处需分别处理。

| 入口 | 现状 | 补齐要求 |
| --- | --- | --- |
| 桌面 | [useWorkQueue](../../packages/desktop/src/renderer/app/useWorkQueue.ts)暂存首发登记前的内容。[useRunController](../../packages/desktop/src/renderer/app/useRunController.ts) 的 `drainQueuedInput` 对已在 Host 的条目仍比较本地 Goal，可能发起取消，也会拼接接力内容 | 登记前标明「仅在本机」，交接后以 Host 条目为准。过期答题、可否合并及范围由 Host 用最新状态裁决。旧界面快照不能导致有效答案被撤销 |
| Web Hub、配对端 | [useSessionQueue](../../packages/web/src/hooks/useSessionQueue.ts)等选中会话空闲且队首属于自己才调用 [claim](../../packages/session-client/src/queue.ts) 和投递。切换会话或关闭页面可能让条目继续等待 | Host 告知等待原因和可执行操作。缺原端授权或附件时显示「等待提交端」，其他端不能冒领。若允许离线派发，先由 Host 验证可延续授权、工作目录、附件和幂等标识 |
| TUI | [App](../../packages/tui/src/ui/App.tsx) 本地维护 `queuedInputs` 和 `heldDrafts`，空闲时再提交。`/force`、`/queue resume` 和清空会改变本地顺序或内容 | 未提交草稿可留本机。承诺排队的条目交给进程内 Host，插队、停止后暂挂、继续与清空均查队列结果。不得把终端草稿显示为已由 Host 接收 |

### H05 生效设置和引擎能力由 Host 统一解析（主动切换模型为 P0）

**本轮进展。** 在已登记的原生工作会话，电脑确认后由 Host 对照提案时的会话版本写入权限。桌面和配对端从目录同步选择。用户默认值继承的完全访问继续要求电脑授权。运行时能力解析仍需继续收拢。下述原始问题用于回归。见[跨端控制验收](session-host-controls.md)。

[配对设置](../../packages/desktop/src/main/mobile-remote/composer.ts)通过 [MobilePermissionModes](../../packages/desktop/src/main/mobile-remote/permission-modes.ts) 暂存等待桌面回显的值，[桌面](../../packages/desktop/src/renderer/app/useBucketOverrides.ts)另推设置快照。[派发前](../../packages/desktop/src/main/mobile-remote/dispatch-session-input.ts)已有权限回执校验和 Host 准入检查。仍需消除两路更新的先后依赖。Host 返回本轮生效值、来源和版本，旧快照不得覆盖新确认，下一轮不沿用未经确认的提权。

[桌面运行时](../../packages/desktop/src/main/desktop-host/session-runtime.ts)按当前绑定解析描述符，[配对运行时](../../packages/desktop/src/main/mobile-remote/session-runtime.ts)另有能力推导。要求从同一绑定和实际运行轮次得到能力，再按设备授权取可用范围。绑定未知时刷新或禁用受影响操作，停止原轮次仍按原授权校验。保留按轮选模型、电脑专属确认和 [Hub 能力限制](../../packages/server/src/serve/hub-session-input.ts)。外部引擎暂不支持普通追加或快聊时，明确告知可选操作。

### H06 IM 与后台入口进入同一工作会话

[IM 绑定会话](../../packages/pet/src/host/session-conversation-bridge.ts)的 `deliver` 复查路由后按运行状态选 `run` 或 `queueNextTurn`。[绑定运行器](../../packages/pet/src/host/session-bridge-wiring.ts)两条路径最终都调用 `submitRun`，原生路径向 Worker 询问接收结果。保留来源身份、原消息标识和路由复查，由会话服务统一决定排队、停止目标和未决输入如何查证。绑定切换后禁止把旧消息交给新会话。

对[桌面定时续跑](../../packages/desktop/src/main/automation-resume-turn.ts)、[Hub 自动化](../../packages/server/src/serve/automation-worker.ts)、[面板任务](../../packages/desktop/src/main/panel-app-bridge-agent-tasks.ts)和 [Mimi 工作控制](../../packages/pet/src/host/pet-immediate-controls.ts)逐条核对目标。写入已有工作会话时同样要通过该 Host 的准入、队列和回执检查。独立任务调度、通知、Worker 内部执行留在原层。注册过的调用仍需用并发用例验证。

## 4. 需要单独验收的边界

**子代理可见性（WM29，P0）。** [手机与 Web 复现](web-mobile-parity.md)显示，过程计数存在时，子代理列表仍可能因为仅检查了第一页而报空。Host 给出授权范围内的父子关系、所属轮次和运行状态，Session Client 负责分页、刷新和重新连接。统计与当前已载入的清单要能区分，查询无结果、尚未读完和无权查看不能共用空状态。见[聊天验收 C61–C64](chat-content-design.md)。

### H07 回执与旧连接

**已有客户端判断。** [配对端重试](../../packages/web/src/hooks/mobileInput.ts)碰到排队键冲突时，会[先查自己的待发项，再查输入回执](../../packages/web/src/hooks/mobileSessionReads.ts)。若队列中已无该项且回执为 `missing`，客户端按条目已移除处理，保留草稿并结束旧键的重试。把这组条件固化到 Host 或共享 Session Client，明确返回可否重试。单独一个 `missing` 不能推出已移除。

按 R-8 对照[桌面提交](../../packages/desktop/src/main/desktop-host/session-v2-methods.ts)与 [Hub 预留和确认](../../packages/server/src/serve/hub-session-input.ts)。[Web 控制器](../../packages/web/app/useHubController.tsx)的非 Hub 发送与旧历史核对，以及[桌面旧桥](../../packages/desktop/src/preload/index.ts)按兼容条件单测。已进入新协议的请求只能按原标识查询。对照测试要先记录差异，不预设两套存储已经冲突。

### H08 CLI 房间

[房间队列](../../packages/desktop/src/main/mobile-remote/turn-queue-host.ts)接入[进程内队列](../../packages/server/src/mobile-remote/turn-queue.ts)，[恢复](../../packages/session-client/src/room-recovery.ts)有独立校验。保留 CLI 写入者和进程语义，明确关闭房间与停止一轮的区别。Host 重启后若没有可靠记录，显示「无法确认」，不自动补发。需另定是否承诺队列跨重启保留。

房间内如只有 Agent / Task 调用，按已保存的请求与结果展示。存在结构化子代理记录时按原房间授权打开，返回原房间。不能把工作会话菜单可见当作房间内已能使用。

### H09 浏览器接管

当前 [BrowserTakeovers](../../packages/desktop/src/main/browser-runtime/takeover.ts)在桌面进程内维护接管状态。按[远程桌面需求](remote-desktop-requirements.md)把等待谁、谁已接管、交还或失效结果关联到原会话请求。设备授权、画面和键鼠继续由平台管理。聊天页关闭或视频断流不能代表用户完成了验证。

## 5. 回归用例

现有测试可从[云端只读保护](../../packages/desktop/src/renderer/runtime/CloudProjectRuntime.test.ts)、[桌面审批提交](../../packages/desktop/src/renderer/app/useRunController.approvals.test.tsx)、[配对端切换与重试](../../packages/web/src/hooks/useRemoteApp.test.tsx)和 [IM 绑定路由](../../packages/pet/src/host/session-conversation-bridge.test.ts)开始。迁移 H01 时保留服务端拒绝旧协议混写的用例，另加新版桌面可写的用例。

下列为待验收行为。界面可不同，检查原请求、轮次、队列记录和最终快照。审批和消息只对有权查看的主体核对。

| 编号 | 操作 | 通过条件 |
| --- | --- | --- |
| H01 | Web 先写 Hub 会话，桌面带附件续聊，接收后断线再连 | 有权者能继续，仅一条输入。旧协议拒绝和真实只读都保留草稿，不能绕过保护 |
| H02 | A 轮停止延迟到 B 轮已开始，另测原生、外部和 TUI 取消失败 | B 不受影响。A 的真实结果可查，未确认时不冒报停止或自动派发 |
| H03 | 手机提交后断线，同时电脑处理同一审批。再测 TUI 提交失败、异步答题、租约过期 | 只有一次有效裁决，重连后有结果或明确待查，不出现失效的可答按钮 |
| H04 | 入队后切走、关端、更换 Goal、附件失效再重连。TUI 暂挂后继续 | 队首顺序、等待原因和归属可查，未获授权不代发，恢复后至多执行一次 |
| H05 | 手机改权限，桌面旧快照晚到，同时切模型或丢失描述符 | 以 Host 生效版本执行，未知能力不猜测，不越权，原轮次仍可核对 |
| H06 | IM 重复投递，与定时续跑、桌面手动发送并发，中途切换绑定 | 同一消息只接收一次，其他有效输入各自可追踪，不串会话 |
| H07 | Desktop 和 Hub 分别测接收、拒绝、未知、缺失、同键异文、排队后移除、切连接和重启 | 逐项记录回执差异。未知或缺失不能当作未送达，同键异文不能覆盖原文 |
| H08 | CLI 房间在发送后重启 Host，再打开旧房间 | 恢复有依据，查不到时保留不确定状态。关闭进程不显示为普通停止 |
| H09 | 手机接管后断流，桌面尝试再次接管，原端迟到交还 | 同一时刻至多一名控制者，旧回执不推进新请求，未经确认不自动续跑 |
