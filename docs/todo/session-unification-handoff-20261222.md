# 会话统一：交接说明（2026-12-22）

先读 [CODESHELL.md](../../CODESHELL.md)、[目标架构](../session-architecture.md) 和 [写入侧说明](session-v2-write-side-20261222.md)。本文记录实施优先级、工作进度、代码入口和验收条件。

## 优先级（2026-12-22 更新）

**先把整体架构做完整，各引擎的底层功能以后逐个接。** 第 2 步交付统一接口和三家适配器，允许单个适配器明确声明某项操作不支持。

1. 发送、追加、停止、重试、Goal 只走一套 Session 接口。界面和 Session Service 都不选择 `agent/*` 或 `external/*`。
2. 适配器声明引擎能力，独立于模型列表。列表未读取、为空或失败都不能影响 Goal 和权限判断。能力本身未知时不得按引擎猜测。
3. 界面和 Session Service 只依据能力、授权、会话状态与操作结果决策。适配器负责协议差异，Host 负责不支持时的统一处理。确认不支持普通插话且输入未投递时，由 Host 将追加排到下一轮。
4. Codex 普通追加的中途插话、思考强度、外部引擎手动压缩、Claude 动态模型列表留待后续。第 1 步仍须完成快聊的 Host 归属、继承和清理，外部引擎快聊可后接。

**架构验收**以 Codex 普通插话为例。以后接入时只改 Codex 适配器和能力声明，界面和 Session Service 均无需修改。若还需要客户端判断引擎，抽象尚未完成。

## 当前状态

- 任务分支 `codex/session-v2/write-side`，基于 `58ab99adb`，工作树在 `.worktrees/session-write-side`。当前工作集中在该本地分支，同一时间只留一方写入。
- 原交接提交 `554569c03` 已实现接收即答复、明确拒绝落盘、三端共用提交、按序交接、指定停止轮次与手机重启恢复待确认消息。停止与占位的三处审查问题已在同一任务分支后续修复。
- 原交接记录的验证范围包括 112 个单测分片、失败分片修复后复测、拆分后的 55 个受影响分片、类型检查、静态检查和桌面构建。

## 第 0 步进度

- `4c2e653a6` 修复 Hub 首发就绪、待确认回执和测试夹具问题。4 路并行跑 12 轮完整 Hub 测试，修复前 21 次失败，修复后 468 次全部通过。手机已安装锁定依赖并通过类型检查。
- `eafa8dff4` 记录了[审查和复现实验](session-write-side-review-20261222.md)。B-43 至 B-45 涉及手机外部停止丢失轮次、旧轮停止误伤待交接输入、查回执提前释放占位。修复提交 `efb4d3232` 的定向回归共 622 项通过。
- [第 1 步设计草案](session-unification-step1-20261222.md) 已按 `8c888cc82` 获用户确认，先修复三处问题，再实施第 1 步。真实应用中的发送、追加、停止、断线重连和手机重启仍待验证。
- 最终改动集中到同一任务分支后交给 Claude 审查。推送、开 PR、合并和发版前分别先征得用户同意。

## 第 1 步：发送收尾和快聊

**1a 首次发送、目标输入**

- `1996eb32d` 将桌面原生首发纳入 `submitInput`。预加载层先显示本地草稿，Host 绑定草稿、主体和授权根。创建证明与用户行证据各自核验，登记不能替代接收回执。
- `3737a0adb` 为新设、替换和继续 Goal 加上版本检查。`a5791a5a5` 以开放问题标识校验答复，沿用原轮次和监听。桌面、手机和 Hub 的授权入口仍各自核验，手机的授权类答复保留设备校验。
- `88690b1d4` 将桌面外部引擎首发的启动和绑定移到预留之后。启动仍由运行时处理，普通提交按五元键查询。目标答复这批定向回归共 944 项通过。
- 继续核对未绑定的旧客户端与内部任务的兼容分支，真实客户端联调前不能据此认定所有入口已经迁完。

**1b 快聊**

- `b34f3b4ca` 在 Host 增加 `QuickChatService` 和 `quick_chat_links`。同一父会话代次只保留一条活跃快聊。草稿登记时迁移关联，每次访问核对当前挂载、创建证明、归档状态和子会话代次。断线只解除连接，最后显式关闭或删除父会话时停止子任务、等在途操作退出、清理数据。
- 覆盖 Host、桌面存储 Worker 和 Hub 输入等 178 项定向测试。真实 Worker 用例使用合成的原生分叉，验证父会话保留和子会话目录、历史、回执清理。尚未验证多台真实设备。
- `6b30e32f8` 增加握手后的快聊协商、`openQuickChat`、`closeQuickChat` 和按轮停止。SDK 沿用 `watch`、`submitInput` 和 `getInputReceipt`，断线按原引用重新附着。快聊正文只含用户输入与目标引用，视图凭据不入摘要。原回执查不到时保持未知，不重发。
- 协议与 SDK 共 177 项测试通过。另有架构预算、桌面预加载、手机协商、桌面 Host、Hub 输入共 106 项通过。各客户端接入进度见下文。
- `96774fc89` 和 `d0a704fdf` 将快聊视图绑定到发起请求的桌面文档和 Session 端口。历史、回执、提交与指定轮次停止均核验父子关联。端口重连需重新取得视图。
- `8edc2d768` 和 `d3bbf6614` 由独立 Worker 复制已完成的上下文，空草稿凭证明创建。Host 每次派发重新检查父会话模型与权限，保留 `quickChatRestricted`。父会话删除前先停止并回收子会话。该批 281 项定向检查使用了真实端口、快照 Worker 与模拟执行器，尚未连接真实模型验收。
- `2861e5257` 让图片暂存和发送标记使用同一个视图授权。子会话保存工作区挂载证明，最后关闭和启动清扫都按证明清理专属目录。若挂载已被替换，保留待清理记录，不能删除新目录的内容。
- 规则见目标架构的“快聊”一节，是用户定的：必须属于一个主会话，带上下文，不写回主会话，不打断主会话，随主会话删除，取消空白快聊。可以连续追问。
- 桌面快聊的审批通知和回答沿用原审批协议，仅交给持有视图的文档。恢复待审批列表会重新检查父会话、挂载和视图。旧的全窗口广播、通用回放和附件枚举排除 Host 管理的快聊。
- `ac16724a2` 将桌面面板改为使用 Session Client。`renderer/app/usePanelBuckets.ts` 管理标签和视图，`sendQuickChat` 提交输入，`useQuickChatFeed.tsx` 观察子会话，停止时必须有执行轮次。移除空白入口、独立模型和权限覆盖。两个标签可同时查看同一快聊，共享草稿和图片。关闭单个标签会释放该视图，迟到的上传结果不会覆盖另一个标签。
- 本批 18 个分片共 955 项测试通过，覆盖 Host、端口、审批、SDK、存储、桌面渲染和架构预算。受影响文件静态检查、Host 测试类型、Server、Session Client、Desktop 类型检查和桌面主进程构建通过。使用测试端口和模拟执行器，仍需真实客户端、模型和长上下文验收。
- `c4bef9614` 让手机在当前配对连接选中的已登记主会话下打开快聊。Host 复核设备、连接、选择和视图，切换或断线撤销原视图。桌面与手机共用主会话快照、输入回执、停止和清理。该批 253 项测试通过。
- `5da5c935c` 将手机入口改为共用 SDK 与桌面观察逻辑。没有主会话时先选会话，打开前说明父上下文和临时存储。手机当前只发文字，旧问题不导入，旧 HTTP 请求提示升级。该批 272 项测试通过，包含手机、Web、桌面面板和 Host，使用模拟传输，未完成真机验收。
- 待完成 Hub 接入。客户端迁移后清点旧的认领和分叉入口，复查显式丢弃草稿与重启后的物理清理。
- `forkKind: "side"` 的分叉可以继续用作内部存储。先读[统一条目方案](session-v2-unified-items-20261216.md)里快聊的 D1–D5。先验收原生快聊。若绑定的适配器不支持快聊，Host 明确告知，禁止静默切换引擎、写回或中断主会话。
- 相关待办：TODO 的 B-01（只显示用户消息）、Q-04（长会话复制上下文很大）。

## 第 2 步：中间模型和 Runtime 接口

1. **定操作契约**。统一发送、追加、停止、重试和 Goal（含设置、继续、答题及其他控制）。沿用第 1 步的提交与回执。修改 `packages/core/src/protocol/session-v2.ts` 后重新生成 `tests/fixtures/session-v3.schema.json`，同步更新 Session Client。
2. **接通三家适配器**。复用 `packages/coding/src/external-runtimes/session-factory.ts` 的 `ExternalRuntimeSession` 与 `registry/descriptor.ts`。原生、Codex、Claude 实现同一契约。能力声明覆盖 Goal、权限模式和可选操作，无需等待模型发现。不要另建一套引擎注册表。
3. **拆开模型与能力**。检查 `main/external-runtime-model-service.ts`、`renderer/app/useExternalRuntimeModels.ts`、`renderer/chat/composerModelPolicy.ts` 和 `renderer/App.tsx` 的 `commitModelChange`。把 `supportsGoal` 和 `permissionModes` 的判断迁到 Host 下发的有效能力。用空目录、读取失败、迟到的旧绑定响应验证，模型列表的变化不能替代引擎能力更新。
4. **收掉旧分流**。逐个迁移 `desktop-host/ingress-methods.ts`、`host/composition/external-runtime-workbench.ts`、`main/external-runtime-renderer-commands.ts`、手机 `run.stop` 和 `useRunController.ts` 里的引擎判断。引擎名称仅用于展示。适配器内部可以继续使用各自的底层协议。
5. **验证结果处理**。分别模拟已插入、明确不支持且未投递、结果未知、目标轮次过期。依次断言只插入一次、只排队一次、仅查回执、拒绝改投新轮。第 2 步由 Host 决定能否排队。持久化和跨端队列管理留到第 3 步。

**保留现状中的关键区别**。Codex 的 `codex/runtime.ts` 已有 `steer`，调用 `turn/steer` 并携带 `expectedTurnId`。桌面在 `main/external-runtime-lifecycle.ts` 中用它回答运行中的 Goal 提问，Claude 不支持中途插入。保留已接通的目标答复路径。普通追加是否可插入要另行声明，Codex 可以暂时声明不支持。适配器将 `ExternalRuntimeSteerRejected` 转为确定未送达的结果，其他投递异常按未知处理，不得自动重发。

第 3 到 6 步见目标架构。桌面队列在 `renderer/queuedInput.ts`，手机队列在 `main/mobile-remote/turn-queue-host.ts` 和 `packages/server/src/mobile-remote/turn-queue.ts`。

## 不能破坏的约定

1. 输入回执仍区分已接收、已拒绝、未知。未知只查回执，不自动重发。“不支持”属于操作结果，“已排队”属于队列状态，均不能当成引擎已接收。
2. 先看会话记录，再认执行进程的拒绝。
3. 会话顺序只管到交给引擎为止，模型运行期间不占位。
4. 停止不排队，并拦下还没交出去的消息；`expectedRunId` 只用来保护更新的一轮。
5. 发送的 Promise 在渲染层仍到整轮结束才完成（`renderer/app/acceptedTurns.ts`），摘要交接和排队依赖这一点。
6. 被拒绝的消息重发要用新标识，原标识的拒绝已经落盘。

## 容易踩的坑

- 改了 `core`、`host`、`server` 后要重新构建声明，否则桌面类型检查读到旧类型。`bun run typecheck` 会先构建。
- macOS 上跑 Hub 测试先执行 `export TMPDIR=$(realpath "$TMPDIR")`，否则 `/var` 和 `/private/var` 路径对不上，有两个用例必失败。
- 预加载层和渲染层的测试不要放在同一个进程里跑，会互相干扰。
- `tests/architecture-budgets.test.ts` 限制文件行数和导出数，超了要拆模块，不能调高上限。目前很接近上限：`useRunController.ts` 1994/2000、`desktop-host/utility.ts` 1499/1500、`headless-server.ts` 1973/2000。先拆再加。
- 分片可以并行，但一次不要超过 4 到 5 个，否则 Hub 用例容易超时。
