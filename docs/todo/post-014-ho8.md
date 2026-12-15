# HO-8 分域方案（0.14 之后，2026-12-15）

来源：`roadmap-0.12.0-20261203.md` HO-8，以及 `desktop-0.12-completion-plan-20261202.md` 第 2 章（"窗口直连 Host""断线后的命令状态""交互 worker 管理"）和 3.5 节。本文只记与源码核对后的差异和本批范围。

## 一、agent 命令准入（本批核查，不改）

直连的 16 个命令见 `shared/desktop-agent-methods.ts`。窗口端口进入 Host 后由 `ingress-methods.ts` 校验参数和会话范围，再用端口的文档授权和 `HostSessionAuthority`（Main 只在授权变化时推送 owner、deleting、stream view）建立请求上下文。之后每次 await、每次派发前都会调用 `assertCurrent()`。

| 命令 | 准入位置 | 为什么 |
| --- | --- | --- |
| approve、approvalKeepWaiting、steer、unsteer、backgroundShells、configure、query | Host 本地（`host-worker.ts` 的 `local` 分支，前提是 worker 可发送） | 只作用于 worker，Host 授权快照已足够 |
| run、cancel、closeSession、forkSession、goalGet/Update/Clear/Extend/Delete | Host 授权后，再经 Main `renderer-prepare`（`main-renderer-ingress.ts`） | Main 持有的是实时原生事实和副作用，不是授权判断：停止信号与 Goal 续跑撤销、浏览器和电脑操控的运行控制、Quick Chat 认领与 fork、配置更新闸门、根目录迁移占用、外部运行时 Goal（Main 状态）、项目/信任元数据、面板 owner 认领、无 worker 时的回退回复 |

结论：16 个命令的授权判断都已由 Host 快照完成。Main 往返里没有多余的授权转发，保留的都是只有 Main 才有的事实。本批不改准入，以上表格作为销账证据。worker 不可用时，`query`/`configure` 等会退回 Main 路径，由 Main 负责拉起 worker，这是有意保留的。

## 二、断线两态（本批实现）

现状缺陷：

- Host 在撤权（换 owner、删会话、文档变更）或端口断开时，对所有在途请求一律回复 -32010 "authority was revoked"。agent 命令即使已经发给 Main 准入或 worker，也和"未发送"无法区分。`agent/run` 在整轮期间都处于在途状态，影响最大。
- preload 对在途 agent 命令断线时统一报 "connection closed"，超时统一报 "timed out"（-32011），两种情况都分不出是否已送达。

做法：

1. Host `server.ts`：agent 命令（`admission === true`）的在途记录增加"是否已发出"标记。`ingress-methods.ts` → `utility.ts` → `host-worker.ts` 在首次可能产生效果的位置之前置位：`renderer-prepare` 发给 Main 前、本地命令 `core.request` 前、外部 Goal 调用前。撤权、断开、异常回复都带 `data.delivery`：未置位为 `not_sent`，已置位为 `unknown`。错误码不变。worker 的"请求结束：exited/timeout"同样标为 `unknown`。worker 自己返回的错误是确定结果，不加标记。
2. preload `desktop-host-client.ts` 的 `agentCommand`：
   - Host 不可用、post 抛错：报"未发送"。
   - post 之后断线或超时：报"结果未知"。
   - Host 回复中的 `data.delivery` 原样传给调用方，错误文本里写明状态。旧 Host 回复不带标记时按"结果未知"处理。
   - 任何情况都不自动重送。
3. 只对 16 个 `agent/*` 命令生效。session v2 的 `submitInput`/`getInputReceipt` 同样标了 `admission: true`，但它们有自己的回执，回复保持不变（有测试固定）。
4. 不改：V2 `submitInput` 的去重和回执、Stop、Goal deadline、审批、外部 worker、其他方法的错误语义。也不改 `preload/index.ts`、`types.d.ts` 和渲染层。首批渲染层仅显示错误文本。后续原生运行的核对见第七节。

## 三、技能、插件、Mimi 的初次核查

仍是"窗口 → Main"的入口（`ipcMain.handle/on`），按文件列出：

- 技能：`main/skills-mcp-ipc.ts`，`skills:inspectGithub`、`skills:installFromGithub`、`skills:installLocal`、`skills:update`、`skills:uninstall`。这些入口经 `callBusiness` 进入 Host，由 `host/composition/skill-worker.ts` 执行检查和写入。市场和 Profile 库的读取已在 Host（`utility.ts` 的 `marketplace.reads`、`profileLibrary.reads`）。
- 插件：
  - `main/plugin-library-ipc.ts` 共 17 个：`plugins:{uninstall,uninstallLocal,update,checkUpdate,install,retryInstallJob,previewLocal,installLocal,approval}`、`marketplace:{add,addRecommended,remove,refresh}`、`hooks:{approvePlugin,revokePlugin}`、`mcp:{approvePlugin,revokePlugin}`。
  - `main/native-plugins-ipc.ts`：`plugins:native`。
  - `main/plugin-library-ipc.ts` 将安装、卸载、市场变更和授权转给 Host。`main/desktop-host/utility.ts` 组装 `hostedMarketplace`，`host/composition/marketplace-worker.ts` 执行写入。`plugins:native` 通过运行中的 agent worker 查询状态、日志或请求重启。Main 继续处理原生交互与审核。第五节列出新增的 10 个窗口直连方法及旧版兼容范围。
  - RC 联查覆盖技能审核、安装更新服务、市场、插件命令、本地审核、preload 契约和主进程构建，8 个测试文件 46 项通过。入口到 worker 的归属由源码核对，未在真实设备安装插件。
- Mimi 和宠物：
  - `main/pet/pet-ipc.ts` 共 26 个 `PET_*_CHANNEL`：快照、工作记忆、派发、注意力、收件箱、长任务、记忆增删改、摘要、跟进、聊天读取、日志、分段、偏好、归档。
  - `main/pet/pet-notice-ipc.ts` 4 个。
  - `main/pet/mimi-presence-ipc.ts` 6 个。
  - `main/shell/mimi-presence.ts` 5 个。
  - `main/computer-use/mimi-companion-host.ts` 14 个。
  - Main 侧通过 `desktop-host/mimi-*-client.ts` 转发到 Host。其中窗口位置、显示、伙伴窗口属于原生 UI，应留在 Main；数据读写类适合迁到直连端口。

后续每个域单独一批：先迁读，再迁写；写入沿用目录编辑的一次性许可，以及"未发送/结果未知"两态。

## 四、本批结果

提交：

- `ccd590524307ceae26e1afe90ad654804a357f89`：Host 侧标记与回复。
- `8cf4a5009381dfde8b5f480e96fa3b75b3f37689`：preload 侧两态。

测试（新增 7 项）：

- `ingress-methods.test.ts` 新增 3 项，用真实 `DesktopHostServer` 和 `ingressMethods`，只替换派发函数：
  - 同一会话里，一个命令未发出、一个已发出时撤权，回复分别为 `not_sent`/`unknown`。
  - 另一个会话的命令不受影响，照常拿到结果；已撤权请求的迟到结果不会产生第二条回复。
  - 文档重载替换旧端口时，`unknown` 与 `not_sent` 同样区分。
  - 派发前失败报 `not_sent`，派发后失败报 `unknown`，worker 的确定错误原样返回。
  - 非命令读取和 session v2 input 的撤权回复与原来逐字相同。
- `host-worker.test.ts` 新增 2 项，用真实 worker 子进程：
  - 派发前检查失败时不置位；本地命令在写入 worker 时置位。
  - worker 崩溃报 `unknown`。
  - 走 Main 准入的命令在 Main 收到之前已置位；Main 的拒绝原样返回。
- `desktop-host-client.test.ts` 新增 2 项：
  - Host 回复带 `not_sent`、旧 Host 不带标记、post 后超时、post 后断线、断线后再次调用，五种情况各自报告对应状态。
  - post 抛错报"未发送"。
  - 整个过程没有重送，也没有降级到 IPC。

首败与变异：

- Host 两项新测在 HEAD 上为红：没有可置位的标记，无从区分。preload 两项新测在 HEAD 上也为红：旧错误文本不含状态。
- 4 处变异（标记永不置位、去掉 worker 写入前置位、去掉 Main 准入前置位、preload 不记录 post 成功），相应测试都变红，改完即还原。
- 审查时发现 session v2 input 也带 `admission: true`，第一版会把它的撤权误报成 `not_sent`。已改为只对 `agent/*` 生效；回退到旧条件时，新增的固定测试变红。

回归：

- `main/desktop-host`、`preload` 下全部 43 个测试文件，加 session v2、acp-host-execution、codex-room-launch，共 45 个文件 234 过、1 跳过（Windows 专用，原有）。
- agent-bridge.nochild 等 3 个文件 44 过。
- `tests/session-v2-read.test.ts` 24 过。
- architecture-budgets 通过，`lint:test-shards` 覆盖 2,974 个文件。

静态检查：

- Desktop typecheck 通过。
- 3 个测试文件用私有 tsconfig 检查，新增部分 0 错；其余报错都在原有代码行。
- 改动文件 eslint 0 错，`git diff --check` 通过。
- 测试文件只格式化了新增段落，各文件格式差异行数与 HEAD 相同。

限制：

- 首批渲染层仅显示错误文本。后续原生运行的核对见第七节。错误对象上的 `data.delivery` 经过 contextBridge 可能丢失，状态以文本为准。
- 进入 Main 准入就算已发出：即使 worker 命令最终没发出，Main 也可能已经执行了停止信号等副作用，所以报"结果未知"。这是有意偏保守。
- 没有在真实 Electron 窗口里断线复现，未装机。

## 五、插件与市场直连（第二批）

Host 继续通过 `hostedMarketplace` 和 `hostedSkills` 在各自的 worker 里写入。支持新方法的工作台窗口直接发给 Host。旧版仍由 Main 通过 `callBusiness` 转发。

已改为直连（Host 方法名 ← 原 IPC 通道）：

- `marketplace/add` ← `marketplace:add`；`marketplace/addRecommended` ← `marketplace:addRecommended`；`marketplace/remove` ← `marketplace:remove`；`marketplace/refresh` ← `marketplace:refresh`
- `marketplace/install` ← `plugins:install`；`marketplace/retry` ← `plugins:retryInstallJob`；`marketplace/uninstall` ← `plugins:uninstall`；`marketplace/updatePlugin` ← `plugins:update`
- `plugins/checkUpdate` ← `plugins:checkUpdate`；`plugins/uninstallLocal` ← `plugins:uninstallLocal`

规则与目录、记忆直连相同：只有 workbench 文档的端口能调用；参数只接受原有字段，字符串有长度上限、不能含 NUL；写入用文档的一次性许可，文档离开即撤销；Host 未提供该方法时走原 IPC，已协商后不再回退、不重发，未发出报"Plugin operation was not sent"，发出后断线报"delivery is unknown"。改了插件命令的写入，要等 Main 确认原生刷新后才回复，和原来 `callBusiness` 的行为一致；确认失败或超时（30 秒）会报错，提示重新加载插件。原 Main 处理器保留给旧版本。

继续留在 Main（有 Main 独有职责）：

- `plugins:previewLocal`、`plugins:installLocal`：本地预览审核绑定到文档，安装时核对审核结果。
- `plugins:approval`、`hooks:*`、`mcp:*`：用户的批准、撤销决定。
- `plugins:createAutomationFromTemplate`：创建定时任务。
- `plugins:native`：原生插件进程。
- 全部技能通道：GitHub 审核令牌在 Main 签发和消费；本地安装、更新会传入窗口给的目录或文件路径；每次写入后都要清 Main 进程里的技能缓存（Main 自己也读技能）。让窗口直连前，还需让 Host 在技能写入后通知 Main 清理缓存。

测试：

- `host/composition/workbench-plugin-library.test.ts`：真实 `DesktopHostServer` + 真实 `hostedMarketplace`/`hostedSkills`，worker 换成本地替身（不联网、不读真实配置）。覆盖 10 个方法、等待刷新确认、确认失败、写者报错、非法参数在预留许可前被拒、文档换代撤权且其他窗口不受影响、并发各等各的确认、关闭后拒绝。
- `preload/desktop-host-client.test.ts` 新增一条：旧 Host 走 IPC、协商后走端口、写者错误原样返回、撤权和断线报"结果未知"、未发出报"未发送"、不经 IPC 重发。
- 变异：去掉刷新等待、放宽确认消费、去掉标签，都会让测试失败。去掉 catch 里的当前性复核、去掉预留前的复核，测试仍通过：服务端回复时会按文档代次改判为撤权，`reserveDocumentCommit` 自己也会检查当前性，这两处是重复防线。

限制：

- `preload/index.ts` 新行沿用文件里记忆直连那几行的单行写法，没有按 prettier 折行，以免占用 2000 行预算；本次直连调整没有增加该文件的行数。
- 没有在真实 Electron 里操作市场，未装机。

## 六、RC1 技能缓存和 Mimi 读取复核

在 `ede7157f0` 核对技能的 GitHub 安装、本地安装、更新和卸载。Host 在 `host/composition/skills.ts` 收到已提交的成功回执后清理本进程的缓存。Main 在 `main/skills-mcp-ipc.ts` 的对应调用成功后清理自己的缓存，更新还会检查 `result.updated`。插件命令变化的广播不承担技能缓存清理。直接移除 Main 的处理会遗漏一次清理。

工作台在 `preload/index.ts` 注入配置端口时，`preload/pet-api.ts` 已通过 `readBusiness` 读取投影、工作记忆、收件箱、长任务、记忆、日志、分段消息和最近会话。在独立副本上用实际的 `createPetApi` 和 `DesktopHostClient` 配合测试端口，逐条核对方法和参数。旧 Host 对前七项可走原 IPC，最近会话缺少端口时返回不可用。八项在协商后遇到撤权或断线均未改走 IPC。客户端测试加上八项路径检查共 42 项通过，未启动真实桌面窗口。

窗口显示、焦点与菜单继续归 Main。记忆编辑、长任务控制、自动提取偏好等操作仍经过 Main，迁移时还需保留通知、授权与提交结果。

## 七、原生运行断线后的结果核对

`737727be0` 在渲染层区分了两类故障。原生 `agent/run` 确定未发出时，结束等待并保留消息气泡。结果未知时，窗口先提示正在核对，再读取原会话的快照。只在连接错误时重试，默认间隔为 250 毫秒、1 秒和 2 秒，含首次读取最多四次，共用 8 秒期限。两条路径都不重发命令。

只认本条 `clientMessageId` 的顶层事件，排除发送前已有的运行。确认本轮仍在运行就保留忙碌状态。确认结束只提示查看会话记录，不推断执行成功。证据不足时提示结果未知。停止、恢复或下一轮开始后，旧核对结果不再改变当前运行。外部运行时和取消、审批等其他命令未改。

候选上逐文件运行 13 个测试文件，440 项全部通过。覆盖旧轮次、其他轮次、读取超时、迟到结果、已到达的终止事件、排队与恢复。超时用例缩短等待时间。同步通过 Desktop 的两套类型检查、改动文件 lint、测试分片和引擎边界检查。未在真实窗口中断网验证。

## 八、RC1 原生输入在提交前断线

在 `8697fa7ef` 的隔离 Electron 工作台中输入消息，先向测试窗口发送 Host 正在重连的状态，再按回车。模型没有收到这条消息，窗口却显示“本轮出错停止”和 `Session Host is disconnected`。Session v2 在解析会话和预读回执时可能已经失去连接。原来的读取错误没有携带投递状态。

`ca268c021` 的读取端给本地连接丢失或换代单独的异常类型。桌面仅在原生输入路径标记投递状态。新输入在解析会话时断开，或只有自己持有新写入记录且预读回执时断开，均提示未发送。已有待确认记录或已进入提交阶段的输入在没有终态回执时保留结果未知。普通业务错误和外部运行时沿用原行为。

在修复前用真实消息端口复现了四项失败，分别在发送前、解析中、查回执中、提交中断开。另用同文案的普通错误检查类型区分。修复后 12 个测试文件共 173 项通过，含这五项。两个独立的 Electron 窗口试验均先发一条对照消息，使用内存模型和真实 worker。

- 回车前断开，保留消息气泡并提示未发送。模型只收到对照消息。
- 第二条已到达模型时暂缓响应，再断开。窗口先提示核对，随后提示结果未知。两条消息各到达一次。

本次用测试窗口的 Host 状态通知让真实 preload 断开端口，未切换系统网络。正式安装包、Host 重启、实际切网和跨设备恢复仍需另验。
