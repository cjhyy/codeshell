# 数字人团队群聊与分步协作

一个项目里可以反复使用同一组数字人。每次打开团队，系统为每位成员准备独立的会话草稿。用户在群聊发目标，团长分工，成员各自处理，结果回到团长会话。用户可以在群里追问，也能单独打开某位成员的会话。

[Codex 的子代理](https://learn.chatgpt.com/docs/agent-configuration/subagents)由主对话分派，独立线程返回结果。Cindy 的同名 Orca 模块让一个 Lead 管理多个 Worker 会话，Worker 完成后主动回报或由运行时补发。CodeShell 已有数字人、团队、独立会话、开场简报和 SendMessageToSession。[Stably AI 独立产品 Orca 和当前协调机制](team-coordination.md)另有说明。本版沿用现有会话，补充群聊展示、回报后的继续派发和可选的固定步骤。

## Session 和 Bot 两种视图

手机和网页的操作见[跨端聊天与验证](session-bot-clients.md)。在桌面端左上角切换。Session 按项目和任务浏览，Bot 按当前本地项目中的联系人和群聊浏览。切换时保留正在查看的 Session、草稿和执行状态，不发消息。下次打开窗口时沿用上次选择的视图。窄窗口先点左上角侧栏按钮。

- **单聊**点数字人继续上次选择的独立会话。还没聊过时会准备新草稿。点顶部头像查看资料、技能和记忆开关。用「切换会话」查看其他上下文，包括明确标注来源群的成员会话。用「新建单聊」开始一段独立对话。普通会话仍可在 Session 视图找到。
- **群聊**点「发起群聊」临时组队。点「管理数字人和团队」打开数字人库，可使用已保存的团队和工作流。群聊以本次启动为单位展示，自动汇总成员的运行、待处理和失败状态。
- **搜索**支持名字、配置名、角色介绍、群名、成员和会话标题。按下方向键选择，回车打开，Esc 清空。搜索只查看当前项目的目录。
- **消息预览**优先展示当前窗口的草稿。已有缓存时，可显示授权会话最近一轮已完成回复的开头。无缓存时显示会话标题、角色介绍或群成员。仅模式偏好写入本机设置，预览不会为每个联系人打开会话或另存消息。

### Bot 消息栏

单聊的消息栏保留附件、文字、语音听写和发送。回车发送，Shift + 回车换行。文字区会向上展开。可以粘贴、拖放文件或点回形针，文件名旁的 × 移除附件。语音沿用已有听写服务，转写后由用户确认发送。

自由群聊多一个 @ 按钮。点选一人或多人后，名字出现在消息里，按钮角标显示人数。再次打开可更改点名。若同名或成员已不可用，先看输入框上方的提示。固定工作流按照预设步骤派单。

模型、权限、Goal、上下文用量、项目和分支控件保留在 Session 视图。切换视图不会重置已有会话的执行设置。若 Session 已开启下一条消息作为目标，Bot 会提示并提供返回入口。运行时可按原来的规则补发、排队或停止。待审批、待回答、传输故障和模型不可用仍会在需要时显示。

## 使用方式

1. **临时讨论**。桌面端选定项目，在「数字人 → 我的数字人」或「数字人团队」点「发起群聊」。选 2–8 位数字人，第一位默认担任团长，可改选。临时分组不会写入团队模板。
2. **反复使用**。在「数字人团队」创建或编辑团队。点已保存的团队名可预览角色、团长与工作流。点「开始使用团队」准备本次会话。两种入口都要等用户发出消息才会启动模型。
3. **自由协作**。保持步骤为空。可以输入 `@` 选择成员，也可以点输入框的 @ 多选，点「更新草稿」再编辑，按 Esc 放弃本次选择。发送给团长后，识别出的点名会限制本轮可派单的成员。实际是否派单由团长调用工具决定。在 Bot 视图核对正文中的点名和人数角标，在 Session 视图核对输入框上方的名单。清空点名后恢复自由分工。已在执行的任务不受影响。
4. **分步协作**。在团队编辑器中设置每步的执行人和交付要求，最多 12 步。同一步可以多人并行，同一人可以再次参与后续步骤。可选「执行 → 复核」「并行分析」「并行分析 → 复核」等起点。固定步骤使用预设成员，群聊中的 @ 不改派任务。
5. **追踪与干预**。点群聊顶部的进度看工作流。点成员、派单或回报的姓名可只读预览其会话。点已关联的回报与派单旁的箭头可以互相定位。待审批或待回答时，点击提示进入成员单聊处理，再点「返回群聊」。两个输入框的草稿各自保留。

### 团队只由团长对接

选「只和团长聊」后，Host 在这个群的启动记录保存 `leadOnly`。团长分派工作，成员回报后由团长答复。消息里的 @ 只是文字。点击「协作记录」可展开交接过程。成员出现提问或审批时，团长的对话直接展示该成员真实的待处理请求。普通群聊仍可从成员入口处理。

成员继续使用原 Session 的权限。只有用户能决定是否允许操作。配对网页和手机在恢复卡片与提交决定时都要核对当前连接、团长会话、项目和团队成员关系。回复以成员会话、请求编号和原执行端代次为准。撤销访问、切换团队、收到过期回放或修改授权范围都不能让旧卡片获得执行能力。

### 例子

把产品经理设为团长，发出「请检查手机注册流程，今天能上线吗？」。第一步让前端和测试分别检查实现和用户操作。即使测试更早回报，也要等前端的结果。第二步由发布负责人核对上线条件。三条回报收齐后，界面会单独标明团长是否已回复。若要修改，可把第三步再交给原来的前端，继续使用已有上下文。团长要明确转交必要的测试结论，成员之间没有共享的完整聊天记录。

## 会话边界

- 每个数字人仍用原来的配置定义角色、能力和模型偏好。本地团队文件保存角色名和步骤。启动时将角色绑定到本次的会话 ID。删除数字人时同步清理引用。没有团长的团队保持原来的独立会话模式。
- 团队群聊展示团长会话的真实记录。状态取自 Session 目录和已有运行状态。界面从当前可见的原生记录匹配派单和回报，无法识别的格式保留原始记录。没有额外的发送队列或轮询。成员单聊的输入和回复不会自动广播。成员处理团长任务时仍能使用自己的会话上下文，注意区分自动转发与模型引用。
- 团长模型负责拆分任务、传递上一步的结论或文件路径、验收和汇总。原生工具用 sessionMessagePlan 限制收件人。固定步骤要求本步每位成员各派发一次，在全部成功回报前拒绝后续步骤。自由协作可在收到回报后再次派给同一成员。派单时不向成员转交团长的候选目录。
- 只和团长聊的固定工作流中，本步全部派单收到回执、仍有结果待返回时，交互式运行会进入已有的等待回报状态。匹配的回报唤醒团长，在本轮提示里说明步骤进度。仅在成员实际接单的那一轮标明派单来源，后续直接输入沿用数字人自己的配置。步骤提醒和临时身份不写入常驻角色说明。
- 只和团长聊时，同一步的并行任务全部派出后，先完成的回报留在原会话的收件箱，收齐后一起交给团长。失败、取消、其他任务通知和用户主动追问仍走原有流程。重启后不按模板推算未收齐的任务。
- 成员的任务仍在排队、执行或等待用户答复时，闲置清理会保留团长本次运行的分工状态。各成员结束或取消后恢复正常清理。这不会让团长显示为持续运行，也不阻止关闭会话。关闭后重新打开或进程重启，仍需重新核对上下文和授权。
- `queued` 和 `started` 是接收回执。只有即时 `completed` 或来源、目的和消息编号匹配的成功回报才满足完成条件。点名范围外、抢跑或重复派单被明确拒绝时显示「未派发」，不计入应收回报。真实派发失败、取消或结果不明会阻止本轮继续派发。业务结果仍需团长核对。并行写同一个文件可能冲突，宜按文件分工或串行。
- 群聊忙碌时新发的消息留在 Session 队列，下一轮重新核对点名。即使团长正在读上一轮的回报，新任务也不会沿用上轮的收件人。成员执行派单时，另发的消息同样排队。对原提问的回答仍发回提问的那一轮。
- 持久化的 ID 只收窄范围。每次用户输入都需要新的候选目录。仅同一活动执行上下文匹配回报时可以复用经过检查的候选，仍须校验项目、工作区和派发权限。队列、取消、审批、自动唤醒复用 Session 服务。
- 带团长的群聊需要全体成员使用支持跨会话工具的原生运行时。使用外部运行时的数字人可从桌面发起独立单聊。Host 会在群聊首发前验证所有成员，包括本轮未被点名的人。
- 同一模板的多次启动各自分组。另一窗口或重载后按授权目录恢复已登记会话的导航。派单状态、步骤和回报数读取 Host 的工作单记录，重启后仍在，也与已加载多少历史无关。新群可根据 Host 封存的名单重新点名尚未启动的成员，成员接单前没有可打开的任务记录。没有工作单记录的旧群仍可打开，派单按普通工具记录显示，并提示没有可核实的团队记录。重启不会另行创建成员会话、恢复其他设备的草稿或自动重派。运行中不动态创建新角色，也不开放群内任意广播。

## 验证

仓库根目录执行 `bun run typecheck`。构建完成后可运行以下检查。原生集成测试用脚本化模型和真实会话服务，让写作者在团长结束首轮后再回报，验证两种模式都能唤醒团长并继续派给审阅者。

```sh
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/core/src/session/session-message-plan.test.ts packages/core/src/protocol/session-workflow.integration.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/shared/digital-human-team-briefing.test.ts packages/desktop/src/renderer/sessionPersistence.test.ts packages/desktop/src/renderer/messages/session/SessionMessages.test.tsx
bun run --cwd packages/desktop build
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-digital-humans.mjs
evidence=$(mktemp -d)
for mode in sequential parallel revision early quick queued question approval cancel; do
  node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/$mode" "$mode" || exit 1
done
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/bot-contacts" parallel bot
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/bot-group" quick bot
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/bot-approval" approval bot
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/bot-queue" cancel bot
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/queued-mention" queued-mention bot
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/targeted" targeted repeat
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/two-windows" parallel restart
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/one-off" quick restart
```

桌面集成脚本使用隔离的 HOME、临时项目和本地脚本化模型，运行真实 Electron、Host、Worker 与会话日志。每个场景输出截图和 `timeline.json`。审批用例只在临时项目创建一个空文件。测试验证消息、权限和交互路径，不能推断真实模型会正确拆解每个任务。

`parallel restart` 在两位成员执行时打开第二个窗口。旁观窗口先看到团长和这两位成员，复核者接单后才能看到第四位。会话可见不保证同一窗口有权读取数字人配置，缺少资料时显示已登记的配置名。若不能确定模型，按当前窗口的模型提示处理，或回到发起窗口继续。两种 `restart` 场景都会退出整个桌面进程，再从相同的隔离目录启动，核对会话编号、成员历史和调用次数。
