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
4. 渲染层入队时按 `requestId` 去重，`useHostSubscriptions.ts` 约第 1024 行：`q.some(queued => queued.requestId === env.requestId)`；resolved 时也按 `requestId` 移除，约第 1157 行。两个会话的请求 id 相同时，后来的会被吞掉，结算一个会把两个都删掉。视图层已经按 `approvalKey` 区分，但入队就丢了。（已修，见下文“第 2 阶段第一批”）
5. 提问、接管和面板授权都不在 `ApprovalsView` 能拿到的数据里。（三类均已接入，见“第 2 阶段第二批”和“第 2 阶段第三批”）
6. 活动导航和 Dock 角标只计 `approvalQueue.length`，不含提问。（已修，见“第 2 阶段第二批”）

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

- ~~入队和移除改按 `(sessionId, requestId)`，修缺口 4~~：已完成，见下一节。
- ~~`useHostSubscriptions` 向上暴露只读的待答提问列表，`ApprovalsView` 显示提问，角标合计~~：已完成，见“第 2 阶段第二批”。运行中答题后下一张卡仍在，要在含 #825 的主线上验证。
- ~~接管：列出进行中接管的读接口，页面只跳转~~：已完成，见“第 2 阶段第三批”。
- ~~面板授权：结构化请求，带唯一 id 和一次性结算~~：已完成，见“第 2 阶段第三批”。
- 验收：四类各用离线夹具覆盖真实到达、被别处处理后消失、过期、跨会话同 id；问答和接管在审批历史里不计为“批准”。

## 第 2 阶段第一批：同 id 不同会话（缺口 4）

渲染层的审批状态全部改为以请求身份 `approvalKey`（会话 + 请求 id）作键，涉及以下几处：

- 入队和重复判断。
- 结算、截止计时器、断连重读快照、Core 退出清理。
- 待答提问的投影和已结算记录。
- 外部运行时请求的待处理与已结算集合。
- 路由表 `approvalBucketsRef`，以及 `useRunController`、`usePanelBuckets` 里对它的读写。

结算只按结构化字段匹配，不看任何文字：

- **结算带会话 id**：只结算该会话的请求。如果只有一个当时没带会话 id 的旧请求，就结算那一条。
- **结算不带会话 id**（旧发送方）：只有唯一匹配时才结算。有多个匹配时一个都不动，记一条日志，然后重读 Host 的待处理列表，列表里已经没有的那条才被结算。匹配为零时，按 id 留下记录，用来挡住随后到达的旧快照（沿用旧行为）。
- **提问卡**：按会话找。不带会话的旧卡片只在唯一候选时使用对应的结算结果。

新增测试共 13 条：`useHostSubscriptions.test.tsx` 的 “two sessions reusing one request id” 一组 12 条（正序、反序各算 1 条），加上新文件 `usePanelBuckets.approvals.test.tsx` 1 条。

- 覆盖：A/B 两个会话同 id 都保留；同会话重复送达只留一条；正序和反序到达；一方到期；断连重读快照；快照在途时实时请求和结算交错；旧的不带会话结算（唯一匹配和歧义）；外部运行时请求的结算先到时只挡住该会话后到的请求；Core 退出时保留外部运行时的同 id 请求；同 id 的提问只结算该会话的卡片；关闭快速对话只清它自己的同 id 请求。
- 除“旧结算唯一匹配”那条在旧代码上本来就是绿的，其余新测试都先在旧代码上确认失败。
- `useRunController.approvals.test.tsx` 的夹具改为按身份预置路由，并断言同 id 的两条路由各自独立。

### `App.tsx` 接线（第二批已做，`8e2bae80d`）

1. `App.tsx` 约第 878 行，侧栏的“正在询问”状态点，`approvalBucketsRef.current.get(env.requestId)` 改为 `get(approvalKey(env))`。在改之前，这里查不到路由，会退回按 `sessionId` 解析会话；带会话的请求不受影响，快速对话里的请求可能把状态点标到正在运行的会话或当前会话上。
2. `App.tsx` 约第 1800 行，`handleAskUserAnswer(requestId, …)` 用 `findAskUserOrigin(transcripts, requestId)` 找卡片：两个会话出现同 id 提问时，答案会发给先找到的那个会话。需要提问卡把自己的会话（或所在会话）一并传上来，要同时改 `ChatView` 和提问卡的回调签名。

## 第 2 阶段第二批

### 一、提问按原会话作答（`8e2bae80d`）

- 侧栏状态点按 `approvalKey(env)` 查路由（上节第 1 条）。
- 提问卡的回调多传一个来源 `{ engineSessionId, bucket }`。卡片给出自己的会话；`ChatView` 和快速对话补上所在的 bucket。后台标签、切换后的会话和快速对话都走这条路。
- `App` 用 `findOwnedAskUserOrigin` 只在来源会话里找卡片，不再跨会话取第一个匹配。
  - 找不到，或者不带会话的旧卡片有多个候选：不发送，提示“无法确定这个问题属于哪个会话”，也不退回当前会话。
  - 卡片已答：不重复提交。卡片已过期：提示已超时。
  - 同一张卡在途时重复提交：只发一次。
- 手动批准、拒绝和运行栅栏都按请求身份（会话 + id）取路由，在第一批已改，本批复核没有只按 `requestId` 匹配的地方。
- 测试：`AppQuickChat.test.tsx` 新增 4 条，走真实 App 状态，覆盖两个会话同 id 各自回答、切换会话、同一运行的下一张卡保留、歧义拒绝、跨 bucket 拒绝、侧栏标记。`ChatView.ephemeral-lifecycle.test.tsx` 新增 1 条，用真实提问卡确认来源被传上来。都先在旧代码上确认失败。
- 第一批让 `useHostSubscriptions.ts` 超过了 1500 行上限（1573 行），本批把提问卡的对账逻辑拆到 `app/questionCards.ts`，没有放宽上限。

### 二、待处理页接入待答提问与角标

- 数据来源：`useHostSubscriptions` 已有的实时待答提问状态（Host 快照与实时事件），不读历史卡片。只列出还在等、没过期、卡片上没答过的提问，到期由已有的截止计时器移除，不用等事件。
- `ApprovalsView` 新增 `questions`。提问用新的只读行 `approvals/PendingNoticeRow.tsx` 显示：类型“等你回答”、会话（沿用“打开会话”跳转）、问题摘要、剩余时间，以及“到提问的会话里，在原提问卡上回答”。没有批准、拒绝按钮，不会调用 `onDecide`，也不进审批记录。
- 分区标题改为“等你处理”，计数是提问加审批；只有两者都为空才显示空状态。搜索同时匹配问题、标题和会话。
- 活动导航的“审批记录”页签和 Dock 角标都用 `waitingForYouCount`：可处理的审批与有效提问，按请求身份去重后合计。
- 测试：`useHostSubscriptions.test.tsx` 5 条（冷读、快照在途、两会话同 id 与别处已答、到期、卡上已答）；`ApprovalsView.test.tsx` 7 条（中英文、跳转、仅有提问、同 id 两会话、显示中到期、搜索）；新文件 `activity/ActivityNavigation.test.tsx` 3 条；`AppQuickChat.test.tsx` 1 条（角标去重合计，答完一条只减一）。都先在旧代码上确认失败。
- ~~已知限制：已过期但 Host 尚未移出队列的审批仍计入角标~~：第三批已修。

## 第 2 阶段第三批

### 一、过期不再计数（`e369168a9`）

- `waitingForYouCount` 按当前时间计数：过了 `expiresAt` 的审批和提问都不计入，即使 Host 还没把它移出队列。原生和外部运行时的审批都走同一个判断。
- 计数随最近的截止时间自动更新（`approvals/useNowAtDeadlines.ts`），不需要等事件。审批页标题计数、活动导航和 Dock 角标都用这同一个数。
- 已过期的审批仍留在列表里显示“已过期”，按钮不可用；历史记录照常可读。
- 渲染层原有的截止计时器本来就会在到期时移出原生审批，所以 App 角标那条测试在旧代码上也是绿的，只作回归；页面计数那条在旧代码上失败。

### 二、浏览器接管（`b61bbecab`）

- 数据来源：Main 的 `BrowserTakeovers` 里处于 waiting 的接管（新增只读的 `waitingList()` 和不带内容的 `onChange()`）。
- 每个窗口只拿到它有权查看的会话：`browser-session-ipc.ts` 对每条调用现有的 `RendererBrowserSessionAccess.assertAccess(sessionId, 窗口)`，正在删除的会话也排除。没有归属窗口的会话（无头、手机）沿用现有规则，任一桌面窗口都可查看。
- 每条只带会话 id、接管 id 和原因（login / verification / user-request / other），不带页面标题、地址、快照或登录资料。
- 接管开始或结束时，Main 向所有主窗口发一条不带内容的变更通知；窗口收到后、以及重新获得焦点时重新读取。交还、取消、标签页关闭、停止运行、删除会话、其他窗口接手会话、关窗，都会让它从列表消失。
- 待处理页用 `PendingNoticeRow` 显示“浏览器接管”、所属会话（“打开会话”跳回原卡片）和原因，说明“在这里查看不会交还或取消”。页面上没有交还或取消按钮。
- 新增 IPC：`browser-runtime:pending-takeovers`。

### 三、面板授权（`78f0f8f1d`）

核实过的真实路径共四处，都弹原生 `dialog.showMessageBox(owner)`：

- `panel-app-bridge.ts` 的 `confirmTaskCookie`（后台任务或本地程序使用已保存的登录，工具任务也经由它）；
- `panel-app-bridge-credentials.ts` 的恢复登录，以及为本地程序授权 Cookie；
- `panel-app-bridge-system.ts` 的在系统浏览器打开链接。

改动：

- 新增 Main 注册表 `main/panel-confirmations.ts`。四处都改为经它弹出同一个原生对话框，按钮、默认取消、文案和前后复核都不变。
- 每个确认有唯一 id，绑定 owner 窗口，只结算一次：只有原生对话框里的确认算批准。对话框取消、关窗、面板关闭或被撤销、面板换会话或换工作区都算取消；已打开的对话框通过 `signal` 一并关闭，晚到的“使用”也不会生效。
- 系统对话框会挡住整个窗口，所以 owner 窗口在前台时才立即弹出；否则请求在该窗口的待处理页等待，用户点“打开确认框”才弹出。同一窗口一次只开一个对话框，前一个结算后，用户仍在该窗口时自动弹出下一个。每个窗口最多同时等 16 个。
- 只有 owner 窗口能列出或打开，其他窗口什么也拿不到。列表只有类型、面板名和会话，不含账号、站点、地址或 Cookie。
- 待处理页显示“面板授权”和请求内容，说明“只在 CodeShell 自己的确认框里决定”。对话框已打开时只显示“确认框已在此窗口打开”，没有按钮；页面上没有批准按钮。
- 新增 IPC：`panel-confirmations:list` 和 `panel-confirmations:reveal`。IPC 总数在原预算内，预算未改。

### 测试

- Main：`browser-runtime/pending-takeovers.test.ts` 7 条，用真实的 `BrowserTakeovers` 和 `RendererBrowserSessionAccess` 覆盖只带最少字段、未授权窗口、无归属会话、换窗口和关窗、各种结束、通知不带内容。
- Main：`panel-confirmations.test.ts` 11 条，覆盖前台立即弹出、取消、后台等待与只能由 owner 打开、一次一个、离开窗口后不自动弹出、关窗、撤销与晚到的批准、对话框失败、窗口不可用、上限、IPC 只对受信 owner 窗口。
- 渲染层：`app/usePendingNotices.test.tsx` 7 条（经真实 preload API）；`ApprovalsView.test.tsx` 新增 9 条（接管 4 条、面板授权 3 条，含中英文，以及过期计数 1 条）；`AppQuickChat.test.tsx` 新增 2 条（接管加面板授权计入角标并随通知消失、到期自动减少）。
- 既有夹具：`panel-task-cookie-consent.test.ts` 改为走真实注册表，并断言对话框带 `signal`；`panel-app-window-bridge.test.ts` 断言撤销面板会取消它的确认；另外两个夹具补了桩。
- `panel-project-binding.test.ts` 里的 “real final storage prepare …” 在本批之前就失败（`discardStaged is not defined`），与本批无关。`packages/desktop/tests/panel-app-main.test.ts` 在本环境 71 条全部跳过。

### 下一批

- 面板授权只有在 owner 窗口里才能定位；其他窗口看不到。是否让其他窗口看到不含身份数据的提示并跳到 owner 窗口，需要产品确认。
- 屏幕录制选择框（`panel-app-protocol.ts`，没有 owner 窗口）不在这一类里，仍是原有的系统对话框。
- 撤权（会话被其他窗口接手）没有专门的变更通知，靠窗口重新获得焦点和下一次变更通知时重读。
- `ActivityNavigation` 的 `counts` 的无障碍文字目前是“{count} 项等你处理”，只适用于审批页；以后别的页签用计数时要按页签给文字。
- 未装机，未在真机或真实窗口上验证对话框弹出时机、`signal` 关闭对话框和多窗口切换。

### RC1 与 #825 的联合验证

在含 #825 的候选上加入第三批变更后，使用独立快照重跑了 13 个临时回归用例。三个测试文件连同原有用例共 230 项通过。以下数字包含在这 230 项中。

- 真实 App 状态下，同一请求编号出现在两个会话。原运行内回答 Goal 问题并重复收到回执后，另一会话的问题和当前会话的下一张卡片都还在。
- 缓存恢复的旧卡片没有会话信息。只有一个匹配时可以结算，有歧义时不发送。
- 在十个不同分页位置恢复，回答及后续文字各出现一次，顺序和输出水位保持一致。

桌面与移动端渲染类型检查、IPC 契约、架构预算和构建通过。隔离 Electron 在真实工作台重载后完成了审批和 worker 恢复。审批页在 1280、820、390 像素的浅色和深色下通过布局与决策回归。原生面板确认在多窗口上的显示时机和物理设备操作仍要单独验收。
