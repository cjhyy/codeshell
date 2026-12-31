# 数字人团队群聊与分步协作

一个项目里可反复使用同一组数字人。每次启动都创建一组独立的工作会话。用户在团队群聊发目标，团长按需分工，成员各自处理，团长收齐回报后验收。用户可以在群聊里追问，也能单独打开某个成员的会话。

[Codex 的子代理](https://learn.chatgpt.com/docs/agent-configuration/subagents)由主对话分派，独立线程返回结果。Cindy 的 Orca 让一个 Lead 管理多个 Worker 会话，Worker 完成后主动回报或由运行时补发。CodeShell 已有数字人、团队、独立会话、开场简报和 SendMessageToSession。本版沿用这套机制，补充群聊展示、回报后的继续派发和可选的固定步骤。

## 使用方式

1. 桌面端选定项目，在「数字人 → 数字人团队」新建或编辑团队。选一位团长和至少一位其他成员。现有团队也可以直接启动。
2. 自由协作时保持步骤为空。团长按实际结果分工、追问和安排复核。点击成员旁的 @ 在输入框追加名字，可以一次提及多人。点名是给团长模型的文本指令。发送给谁仍由团长调用工具决定。
3. 需要固定流程时，在编辑团队里添加步骤并指定交付要求。每步可指派多人并行，同一人能在后续步骤再次参与。至少两位非团长成员时可以从「执行 → 复核」或「并行分析」起步。最多 12 步。
4. 保存并「开始使用团队」，为团长选择原生模型，发送实际目标。仅创建或打开会话不会发起模型调用。原生工具沿用现有权限和审批。
5. 群聊显示派单、成员回报和团长总结。点消息旁的记录图标展开原始工具信息。点顶部成员进入其独立会话，点「团队群聊」返回。成员私聊不会自动广播。各会话保留自己的草稿。右上角可查看本次启动的步骤。

## 会话边界

- 每个数字人仍用原来的配置定义角色、能力和模型偏好。本地团队文件保存角色名和步骤。启动时将角色绑定到本次的会话 ID。删除数字人时同步清理引用。没有团长的团队保持原来的独立会话模式。
- 团队群聊展示团长会话的真实记录。成员栏只关联本窗口本次启动的会话。状态取自 Session 目录和已有运行状态。视图只读原生派发记录和回报，无法识别的格式保留原始记录。界面不会在后台另发消息或轮询。
- 团长模型负责拆分任务、传递上一步的结论或文件路径、验收和汇总。原生工具用 sessionMessagePlan 限制收件人。固定步骤要求本步每位成员各派发一次，在全部成功回报前拒绝后续步骤。自由协作可在收到回报后再次派给同一成员。派单时不向成员转交团长的候选目录。
- queued 和 started 是接收回执。只有即时 completed 或来源、目的和消息编号匹配的成功回报才满足完成条件。失败、取消或派发结果不明时阻止后续派发。运行成功只代表该轮结束，业务结果还需要团长核对。并行写同一个文件仍可能冲突，宜按文件分工或串行。
- 持久化的 ID 只收窄范围。每次用户输入都需要新的候选目录。仅同一活动执行上下文匹配回报时可以复用经过检查的候选，仍须校验项目、工作区和派发权限。队列、取消、审批、自动唤醒复用 Session 服务。
- 本版没有运行中动态建人、成员间任意广播或跨进程自动续跑。外部运行时仅保留自由团队简报，不能执行分步工作流。重启会丢失本窗口的群聊导航、未发送的草稿与内存中的执行进度。已登记会话仍可查看。冷启动不根据历史自动重发。

## 验证

仓库根目录执行 `bun run typecheck`。构建完成后可运行以下检查。原生集成测试用脚本化模型和真实会话服务，让写作者在团长结束首轮后再回报，验证两种模式都能唤醒团长并继续派给审阅者。

```sh
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/core/src/session/session-message-plan.test.ts packages/core/src/protocol/session-workflow.integration.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/shared/digital-human-team-briefing.test.ts packages/desktop/src/renderer/sessionPersistence.test.ts packages/desktop/src/renderer/messages/session/SessionMessages.test.tsx
bun run --cwd packages/desktop build
(cd packages/desktop && node scripts/e2e-digital-humans.mjs)
```
