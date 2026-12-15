# EX-1 桌面“需要你”统一入口：方案与分期

来源：`eff96aed7:TODO.md` 的 EX-1（统一“需要你”入口：提问、审批、接管、面板授权合一，需要 UI 设计），以及 `docs/todo/roadmap-0.12.0-20261203.md` §5.6 的 EX-1（规模 L）。

基线是 `b6238c299`。本方案只读核对过以下几处：

- 集成候选 `4c04f53ae` 的 `App.tsx`：相对基线只多了一处 `workspaceAuthority`，与审批接线无关。
- 主线 `148ae5b4f`（#825）：答了运行中的 Goal 提问后，下一张提问卡不再消失。该提交不在本基线里（本树没有 `withinRun`），本方案不合入它，第 2 阶段要在含 #825 的主线上接线。

## 原则

- 只展示真正能处理的请求。来源必须是活的结构化请求：有请求 id 和归属会话，并且有回执通道。不从对话文字里猜，也不从历史记录里恢复动作。
- 不新建页面：沿用现有的“审批记录”页 `ApprovalsView`（待处理分区和历史分区）和活动导航。
- 每类请求只有一套状态，由原有处理通道负责。统一入口只展示请求、跳转到原处，或复用原来的处理按钮。
- 不改变权限、审批记忆和决策语义。回答问题和交还接管都不等于“同意”。

## 四种入口现状

| | 工具审批（含电脑操控） | 用户提问（AskUser / Goal / 外部运行时提问） | 浏览器接管 | 面板授权（已存登录的使用确认） |
| --- | --- | --- | --- | --- |
| 数据来源 | `onApprovalRequest` 和 `getPendingApprovals` 汇入 App 的 `approvalQueue`，作为 props 传给 `ApprovalsView` | 走同一条通道，`toolName === "__ask_user__"`，但在 `useHostSubscriptions.ts` 里提前 `return`，只投影进对话（`questionsRef` 和对话 reducer），**不进** `approvalQueue` | 工具结果里的 `BrowserTakeoverReceipt`，存在对话的工具卡上；用 `browserTakeover(sessionId,id,"status")` 查状态 | Main 进程 `panel-app-bridge.ts` 的 `confirmTaskCookie` 直接弹系统 `dialog.showMessageBox`，渲染层看不到 |
| 唯一身份和归属 | `(sessionId, requestId)`，即 `approvalKey`；`source` 区分是 Core 还是外部运行时 | `(engineSessionId, requestId)`，可选带 `toolCallId` | `(sessionId, receipt.id)` | 面板实例（guest、应用 id、修订号）加项目路径；没有可跨窗口引用的 id |
| 可执行状态 | 在队列里，且未过 `expiresAt` | 卡片未答（`answer === undefined`） | receipt 的状态 | 只在对话框打开期间 |
| 取消和过期 | `onApprovalResolved` 移出队列（别处决定、超时、撤回）；`expiresAt` 是绝对截止时间 | resolved 后由服务端标记已答；Goal 按 #825 的规则处理 | `return` 或 `cancel` 由 Host 回执 | 关闭对话框即取消；修订号或范围变化时拒绝 |
| 处理通道 | `decideEnvelope`，即 `approve(sessionId, requestId, …)` | `handleAskUserAnswer`，即 `submitAskUserAnswer` | `useBrowserTakeover.act` | 系统对话框按钮 |
| 现有入口 | 对话里的审批卡和 `ApprovalsView` 待处理分区 | 对话里的提问卡和置顶倒计时 | 对话里的 `BrowserTakeoverCard` | 系统对话框 |

Task Inbox 的 `status: "waiting"` 没有说明在等什么，也不带请求 id，**不能**用来识别以上任何一类，只能作为跳到会话的入口。

## 已有覆盖

- 待处理分区已经做到：按 `approvalKey` 区分会话，同一 id 出现在不同会话时仍能分别操作；保持队列顺序；会话和文件范围按原样转发；搜索、分页、风险标签、键盘可达的原始参数。
- 历史分区已经做到：来源和结果筛选、分页、读不懂的条目计数、旧日志导入一次、打开会话（通过 `OPEN_NOTIFICATION_SESSION_EVENT`）、已归档会话不可打开。

## 已确认的缺口

1. 待处理的审批卡不显示属于哪个项目、哪个会话，也没有跳转，跨会话时分不清。（第 1 阶段修）
2. 待处理分区不认 `expiresAt`：过期后到移出队列之前，仍显示批准按钮。（第 1 阶段：显示为已过期，不再提交）
3. 卡片不显示请求类型（工具审批还是电脑操控）。（第 1 阶段修）
4. 渲染层入队时按 `requestId` 去重，`useHostSubscriptions.ts` 约第 1024 行：`q.some(queued => queued.requestId === env.requestId)`；resolved 时也按 `requestId` 移除，约第 1157 行。两个会话的请求 id 相同时，后来的会被吞掉，结算一个会把两个都删掉。视图层已经按 `approvalKey` 区分，但入队就丢了。（第 2 阶段：该文件不在本批范围）
5. 提问、接管和面板授权都不在 `ApprovalsView` 能拿到的数据里。（第 2 阶段）
6. 活动导航和 Dock 角标只计 `approvalQueue.length`，不含提问。（第 2 阶段）

## 布局示意

窄屏（< 640px）每条一列：

```
[类型] 电脑操控 · 风险 中
会话：修构建 · Release work  [打开会话]
工具名 / 摘要
[仅本次批准] [本会话一直允许] [更多范围▾]
[拒绝] [理由▾]
```

宽屏：类型和会话在同一行，右侧是风险和打开会话；按钮行不变。过期的条目把按钮行换成“已过期，不能再处理”。提问和接管（第 2 阶段）只显示“去会话处理”，不显示批准按钮。

## 分期与验收

**第 1 阶段**：只改 `renderer/approvals/`、它的翻译和专属测试。

- 每条待处理请求显示类型、会话标题和项目，能打开会话；会话不在本窗口时显示短 id。
- 过期的请求不显示按钮，不调用 `onDecide`。
- 同一 `approvalKey` 重复出现只显示一条。
- `__ask_user__` 即使进了队列，也不会显示成批准或拒绝。
- 中英文都覆盖；原有历史、筛选、分页、键盘操作、风险提示和决策参数保持不变。

**第 2 阶段**：统一接线，需要改 App、`useHostSubscriptions` 和 Main，下一轮做。

- 入队和移除改按 `(sessionId, requestId)`，修缺口 4，补 hook 测试：同 id 不同会话两条都在，结算一个只删一个。
- `useHostSubscriptions` 向上暴露只读的待答提问列表（`pending` 投影：会话、问题摘要、截止时间）。`ApprovalsView` 新增 `questions` prop，只显示和跳转到原卡片回答，不在这里提交。缺口 6 的角标改为把审批和提问合计。需在含 #825 的主线上接线，并验证运行中答题后下一张卡仍在。
- 接管：Host 提供跨会话列出进行中接管的读接口（带 sessionId、receipt id、状态），页面只跳转。
- 面板授权：Main 把对话框改为结构化请求，带唯一 id 和回执，才进统一入口。在此之前保留系统对话框，不做未接线的 UI。
- 验收：四类各用离线夹具覆盖真实到达、被别处处理后消失、过期、跨会话同 id；问答和接管在审批历史里不计为“批准”。
