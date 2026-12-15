# 0.14 后手机 B04 与 B03c 独立复审

2026-12-15。基于[路线图第 5 节及 D27](roadmap-0.12.0-20261203.md)、[手机会话契约](mobile-conversation-capabilities-prd.md)、[界面核查](post-014-mobile-ui-audit.md)、[Host 核查](post-014-mobile-host-audit.md)、[目标与状态](post-014-mobile-goals-state.md)、[历史文件](post-014-mobile-history-files.md)。本页是工作包证据，不改总清单和台账。

## 基线和结论

- 独占树 `.worktrees/drive-codex-2okmh8ao`。起始 HEAD 为 `a4cff707c39cf82c209a5a92ce72acc90f7f0835`，工作区干净。检查本地分支、工作树和共同祖先后执行 `git fetch origin main`，结果 `e30110322546a847055ce9be9bcdabc0c1114126`，抓取时与任务基线一致。由 FETCH_HEAD 以 --no-track 建立 `codex/mobile/post014-terminal-demo-2okmh8ao`，只快进到指定输入。共同集成 `0bf4954d65d5d70616eb24515c59a217492a00fd` 在主线之上 94 个提交，包号仍为 `0.13.0-rc.1`。
- 工作期间共享的 `origin/main` 于 14:20:39 更新为 `405a25d0fc6442b1bae1f9c1be366d63dfaa685c`。重新检查共同祖先，新增 57 个提交均在指定输入内。此时 `origin/main...0bf4954d6` 左右计数为 0 和 37，`origin/main...a4cff707c` 为 0 和 77。本树保留原始输入，没有变基、推送或合并主线。
- `git merge-base a051299a1 a4cff707c` 为 `a051299a1eeb4ec7a59a533897fbba59ed7fb5b9`。按三点差异逐文件复核 50 个文件，手机 17、Core 4、Desktop 9、Host 5、Server 5、Web 8、集成测试和交接各 1。差异留在本树 `artifacts/b04/review.diff`。以下日志名都相对 `artifacts/b04/`，截图在其 `screens/` 子目录，均不进 Git。
- 指定本地集成的实际代码覆盖 #591（`67a1a1487`）、#592（`286a69669`）、#589（`91c5d95e0`）和 #590（`4e4817fd2`）的相应能力。判断依据为指定候选的实际入口和测试，不从旧表“待 CI”推导线上状态。

| 工作包 | 总表可引用的本地结果 | 尚需分开记录 |
| --- | --- | --- |
| MO-4 | 对应项目的桌面终端面板、双向共享、重新连接、关闭和重启只读历史、关开关与项目隔离 | 真实手机键盘、系统挂起和真实网络切换 |
| MO-5 | 当前可授权原生子任务的引导与停止，过期、重放、同父兄弟和失权均有验证 | 旧端无控制句柄时只读。外部 CLI 依其运行时展示，未接入原生控制 |
| MO-7 / D27 | 首次使用入口、免配对的本地演示、断网交互与重置 | 签名设备、商店材料、上传与审核归 RL-8 |
| MO-1 | 可以补记下表分项和本批修复。不能整包关闭 | M3 最终写入竞态须用另一组整合后的接口再验。设备与账号验收另列 |
| M2、M4、M5、M6 | B03c 复核，新增跨组件撤权修复和原生缩放证据 | 复用已有条目。U1–9、M1–6、MO-6、OT-2 和 HO-10 不重复扣减叶子。MO-2/3、RTC 与第三方服务归 B10 |

## B03c 的四个重点

### M2 与 M6

- M2 按房间、线程、意图及设备核对迟到回执。增强版 `cli-session` 覆盖三张合成图、移除和重选、首次拒收后沿用原 ID、误入其他房间的回执和正确迟到认领。原生 `chat-settings` 覆盖终态触发回执查询。未知结果不能导致自动补投。参见 `roomRecovery`、`mobileSessionReads`、`useRemoteApp` 和第 32、60、76 分片。
- M6 以运行、执行者和调用标识归并步骤，先收到结果再收到开始、重复页、同名工具和失败步骤均需保留正确展开内容。工作会话测试、`chat-settings` 步骤展开与 `room-approval` 断线目录一起核对。没有实时证据不继续显示运行中。图为 `{320,390}-steps.png` 和 `{320,390}-directory.png`。

### M4 历史图片与附件

- `tests/session-v2-read.test.ts` 走生产 RemoteHostManager、认证 WS、HTTP 暂存和 V2 预留。一次输入含同名异色 PNG 两张及 PDF，另有桌面粘贴图。重开登记库后，第二个模拟设备经本地中继读历史，核对条目、附件、会话、工作区、内容及授权。V2 集成用小图等字节替身，确认传输和归属。房间另沿 `rooms/attachment` 核对房间、外部线程、序号、偏移与摘要，旧记录不按名称或时间猜配对。
- 单独在受限 Electron 中执行 `session-attachment-thumbnail.ts`，由真实 nativeImage 解码、缩放、再解码。两张合成 PNG 只在测试中生成。960×480 的 2387 字节图变为 160×80 的 276 字节图，480×960 的 3346 字节图变为 80×160 的 267 字节图。逐像素最大偏差均为 0，输出摘要不同。超 4 兆像素、超 2 MiB 和 PDF 均被拒绝生成缩略图。见 `native.mjs`、`thumb.log` 和 `final-thumb.log`。这一步和多设备传输是两个独立实验。
- 生产 RN Web 的 `history-files` 只申请可见的两张缩略图，逐一点击才取对应原图，PDF 保持文件入口。410 只影响当前图，403 撤下当前授权内的图片。手机 API 在队列等待和异步读取后检查授权版本、连接和取消状态。旧记录、无路径或无归属时只用可验证的旧路径或文件名提示。没有引入原图持久缓存。图为 `mixed`、`original-0`、`original-1`、`deleted-image`、`revoked-images`。
- 复审发现跨组件撤权漏项。挂起 PDF 请求，打开 Markdown，随后让 PDF 返回 403，已打开的正文仍可见。先有 `red-revoke.log`，`a58476492` 在工作区预览和 iOS PDF 预览订阅现有失权事件，撤下内容，并让已有清理逻辑回收临时 PDF。Web 断言正文消失且能带草稿返回，见 `revoked-document`。iOS WebView 未在设备上执行，Android 文件打开仍服从既有平台能力。

### M5 工作区链接

- 只从可核对的 V2 原消息发起工作副本读取。手机附带 Host、项目、会话、条目、游标、工作区和目标，Host 复核原始链接、当前授权与路径边界。拒绝越界、二进制或超限文件。无工作区、旧端或无文件能力时不推断电脑路径，外部房间和 Mimi 没有借用其他会话的读取能力。HTTP(S) 仍是外部链接，PR 跳转在测试中拦截。
- `history-files` 在非零聊天滚动处保留半句草稿。绝对路径 TODO.md:35 进入源码，检查目标行文字、背景与邻行不同、在视口内。中文带空格的相对路径打开排版后的 Markdown，重开读取变更版本。越界行显示提示且仍有正文，删除、撤权、断线各有状态。返回偏移差小于 3 像素。切到第二个工作区打开同名文件后放行第一个工作区的迟到响应，不能覆盖。`0723aecd8` 补强工作副本变更和窄屏回归。图为 `line35`、`markdown`、`changed`、`overflow`、`missing`、`denied`、`other`、`disconnected`、`return`。

## B04 的生产路径和修复

### MO-4 终端

桌面 `RemoteTerminals → pty-service → ptyRemoteList / ptyRemoteAttach → TerminalPanel` 已有共享 PTY 和历史存储。桌面以目录核对实时条目和保存的历史。关掉远程访问会终止远程新开的终端，并移除桌面终端的远程查看者。开关默认关闭。手机的项目筛选用于选对终端，Host 的远程终端授权仍是电脑级开关。

- `red-host.log` 复现主动结束时遗漏手机查看者，尾部合并输出及退出帧丢失。`2142ab35e` 先退役会话再结束 PTY，只通知一次，发送前检查开关和查看者。测试让原查看者断开，离线输出进入重放，新连接重接原 ID，旧输入无效，桌面和新手机共同输入，结束后最后输出先于退出到达。
- `red-tools.log`、`red-tools-reconnect.log` 复现父项目自动挂到嵌套项目，以及断线期间终端退出后重连仍显示运行。手机列表和 Dot 数量改用所有挂载根中最长匹配，返回其他项目时解绑。重接 not_found 标记结束。缺失项目不借用别的目录。`red-legacy.log` 证明缺少项目 ID 时仍能触发在主目录新建，现禁用并说明原因，保留连接已有终端。明确无项目与旧端无标识分别处理。
- 第 29、40 分片分别覆盖服务、终端面板选择和同 ID 实时切换历史。Electron 实验经真实配对回环、preload IPC 和本机 PTY 验证手机新建、桌面及手机双向读写、撤权、完整重启与只读回放。桌面面板组件用受控渲染器另验，未声称手动点击真实用户桌面。在第二次实验中加了两个真实临时项目，子目录也是独立项目。错误项目列不出对方终端，直接挂接也被拒。断开 WS 后桌面写入标记，原合成设备重新认证接回相同 PID 并回放离线输出，原终端自然退出，另一个由手机主动结束。第三个用来验证关开关撤权。重启后核对项目和历史内容。见 `paired-b04.mjs`、`final-remote-terminal-history.log`。图为 `terminal-{dot,empty,created,reconnected,ended,disabled,reenabled}`。
- 在 `af9b9476f` 前，撤权后重新启用且没有终端时，隐藏的 xterm 仍会显示旧输出。`red-reenable.log` 中可见旧的 READY。现撤下选中项、结束标志和显示内容，并在旧输出仍在排队时追加终端复位。实际 xterm 的手机与独立页面在合成传输下另跑 22 组布局、滚动与状态切换。见 `terminal-browser.log`、`terminal-layouts/metrics.json`。

### MO-5 子任务

`useRemoteSubagents → handleClientEvent → handleSubagentCommand → agent/subagentControl` 沿用当前原生工作进程。先核对根会话读取权和直接父子关系，再校验当前原生选择、查看者、设备和 bridge。引导和停止都绑定本次运行的 attempt，成功后旧句柄失效。失联或结果未知不自动重试。

- 迟到的子任务目录、记录或控制句柄可能越过工作区变更。另有手机刷新被拒后保留旧目录和正文的问题。`red-host.log`、`red-clients.log` 复现，`03b21a7bc` 复用实际授权的 assertCurrent，在异步边界复核授权及亲缘关系，客户端丢弃被拒结果。第 20、32、60 分片验证同父另一个子任务不能消费句柄、重复引导仅入队一次、重复停止失效、其他子任务的句柄不变。
- Electron 真实 Host 和 worker 使用合成模型回环响应（`final-mobile-subagent-control.log`），收到一次用户引导，重放失效，停止后父任务正常完成。手机生产包另验有控制能力的任务、只能查看的任务和返回父会话。外部 CLI 独立房间只按 Agent/Task 等已有记录展示，未显示原生引导和停止。图为 `child-{readonly,guide,queued,stopped}`。

### MO-7 与 D27

`AccountScreen` 首次使用可进入 `demo-app`。演示由本地状态和定时器驱动，退出后销毁。复用 #589 的实现。`ae31105e8` 增强 `demo-smoke` 以实际 Host 命名空间预置合成设备、密钥、最近会话和检查点，未指定自动连接。资源加载后断网，批准、发送、停止、等过回复期限、退出、再进重置、拒绝、再退出。检查演示期间零 WebSocket、无业务请求、零相机访问、配对键无瞬间写入或删除，前后存储相同。英文首屏另从账号服务不可达状态进入演示。图为 `demo-{entry,english,approval,sent,stopped,reset}`。

## MO-1 的旧表与现行契约

| 功能 | 当前能力及证据 | 边界 |
| --- | --- | --- |
| 手机附件与 Markdown | 手机选择器、拍照取消和权限、顺序、草稿替换、失败重试有本地测试。工作会话与 CLI 的生产界面核对提交的附件，流式 Markdown、中英文和显式链接见 `chat-settings`、`cli-session`、`history-files`。跨设备归属见 M4/M5 | 系统杀进程后恢复未发送照片是独立的产品与隐私边界。这次只复用现有草稿、输入身份和回执，不新增照片落盘 |
| 多问题表单 | `roomApprovalReview → RoomApprovalInbox → ApprovalCard.RoomQuestions`。三间未打开的房间断线期间出现同一请求号。分别拒绝和允许普通审批。第三间多选目录与正文，第二问先选再改自填，未答完时禁用，最终整表只有一帧，原生会话和其他房间没有打开或订阅。见 `questions`、`approval-a`、`approval-b` | 只按 Host 的问题结构呈现。既有 #590、MO-6 沿用 |
| 倒计时与一直等 | 原生提问显示推荐答案和实际递减的倒计时。点一次后等待同会话、连接、代次和请求号的去期限重发，仍可提交其他答案。另一会话同 ID 曾会提前确认。见 `red-wait.log`、`green-clients.log`、`countdown` 和 `5b33af79d` | 只有 Host 给出有效期限和 keepWaitable 才发请求，旧端不假定支持 |
| 记住范围 | 原生可记忆的路径工具支持本次、会话、项目，另区分当前文件、所在目录及工具。用同 ID 新代次替换卡片会继承旧选择，`red-tools.log` 已复现。`5b33af79d` 以原生或房间的请求身份重建表单。生产界面核对新代次只发 once，主动选择时分别发 session/dir、project/dir。见 `scope` 和 `session-tools` | 不扩大一次性审批、Mimi 或房间问题的范围。只核对手机和已有 Host 接口，没有改通用授权存储 |
| 模型、权限、两种房间 | 采用后续 Host 核查里的 U1–3。原生显式命令清单、单轮模型和强度、权限选择按 composer.read 及版本提交。提权仍需桌面确认。Claude Code 和 Codex 独立房间经 RoomModeAuthority，仅对明确可写、允许切换的目标展示。房间模型按现有启动契约。M1 占用沿用既有 room.check。新建、切换、只读和旧声明分开验证 | 没有清单时保留普通输入。旧 setter、房间模式回显不代表有切换权限。不恢复方案模式、云端执行位置或给独立房间虚构逐条强度。跨 worker 的模型回退和真实供应商仍按 U3 边界 |
| 语言 | `PhoneLanguageProvider` 支持跟随系统、中文、英文。复现切换后会话和设置导航仍是中文、英文首屏凭据字段与登录按钮仍是中文。见 `red-lang.log`、`red-login.log`、`red-panel.lang`。`ae31105e8` 和 `4e661a818` 补齐首次使用、设置入口、主导航、Dot、终端与子任务入口。语言切换核对原草稿、同一连接与返回系统值 | 覆盖上述路径。部分深层设置、诊断、子任务通知和 Host 返回的原文仍可能显示中文，未宣称逐字符串全部翻译 |
| Panel | 既有 Dot → PhonePanelBrowser / PanelsTool，按连接和会话读取面板清单，打开沿用 `/mobile/?nativePanels=1` 及现有上下文和兼容性判断。补正英文面板仍优先显示中文标题的问题。按当前语言取对应标题，缺值回退默认标题。英文界面检查可用和停用两种面板的实际按钮状态，见 `english-tools`、`english-panels`。`session-tools` 跑手机入口和空目录，`session-dot` 核对会话切换、外部房间和 Mimi。`bun run test:mobile-panel-downloads` 验证隔离来源、确认、完整下载字节、Range、口令轮换和撤权，见 `final-panel.log` | 未接入真实第三方面板或执行真实插件。原生 WebView 行为仍需设备验收 |

U4–9 的项目和执行位置、两个加号、Mimi 回复与活动、历史缺口提示和设置加载沿用两批记录。此次未重做这些入口。M3 只引用 [B03b 联合验收项](post-014-mobile-goals-state.md)。此树尚未整合原生和外部运行时在最终写入处比对目标 ID 与预期版本的接口，不能据此关闭 M3。未改 Goal 或其测试、通用审批、上下文或引擎。

## 隔离与复验方式

- 使用独立 HOME、TMPDIR 和空白环境，依赖安装与测试限本树。Bun 1.4.5、Node 26.13.1。根目录 `bun install --frozen-lockfile`，手机按独立锁文件和 README 执行 `npm ci --ignore-scripts --no-audit --no-fund`。没有改锁文件、共享依赖或工作流。Electron 只取已有依赖缓存中的安装包到本树。初始依赖链接留在本树忽略目录中。
- 真实进程验证前检查入口和替身。真实 Electron 走仓库隔离 harness、模拟钥匙串、空临时资料、受控地址和禁用外联的测试配置。Main / worker 只连接合成服务。终端在 node-pty 的 spawn 边界核对隔离 HOME、cwd 和哨兵 shell，实际仅执行临时编译的 `echo.c` 无参测试程序，不解析命令，不运行登录 shell 或用户初始化。见 `host-probe.mjs`、`pty-procs.log`、`e2e-remote-terminal-history.mjs` 和 `e2e-mobile-subagent-control.mjs`。没有运行旧的 external-session 验收脚本或调用真实外部代理、账号及模型。
- 实际本地 HTTP、WS、本地 TLS 中继、Electron 进程、生产 RN Web 受控 WS/HTTP、组件替身是不同证据层。物理手机、本机系统权限对话框、真实账号中继和跨公网服务均未执行。没有签名、装机、外发或发布。

## 验证记录

- 根目录 `bun run build`、`bun run typecheck`（含构建）、`bun run typecheck:tests`、手机 `bun run --cwd apps/mobile typecheck`、`bun run --cwd packages/desktop build` 均通过。手机最后调整面板标题后再次跑手机类型和测试。全仓 `bun run lint` 0 错误，82 条警告在改动外。改动的 packages 文件单独 ESLint 无输出。`lint:engine-bypass`、`lint:test-shards` 和 `lint:workflow-test-paths` 均通过，覆盖 2965 个测试文件，最大进程 57 个文件，239 条工作流路径有效。`git diff --check` 通过。
- 生产 Expo Web 在隔离 Chrome 运行，合成配对和 HTTP / WS 响应。最后一轮共 25 次脚本调用，退出码全部为 0。10 组各跑 320、390 两种宽度，含 demo、chat-settings、session-tools、session-dot、subagent-controls、room-approval、history-files、cli-session、work-recovery、session-drawer。quick-chat 和 workbench 两组各在一次调用内测两种宽度。另跑旧声明的子任务、会话设置与 CLI 三组。见 `ui-final`、`export6`、`*-320.log`、`*-390.log`、`*-both.log`、`legacy-*.log`。截图在 `screens/`，独立终端截图在 `terminal-layouts/`。原生 iOS、Android 和 TerminalSurface DOM 生产导出通过，见 `native-export`，未安装。
- 初次 Electron 原生探针以 CommonJS 加载失败，改为 ESM 后两次通过。初次 session-dot 对动态附带时间的控件使用完整标题精确匹配，改为标题前缀，另有精确时间和请求断言。红测与工具故障保留日志，均不算最终通过数。
- 真实 CI 计划见 `plan`。按 `bun run test --shard N` 逐组串行，手机与独立 TLS 经 guarded runner，最终日志为 `final-N.log`、`final-phone.log`、`final-relay.log`。架构预算 6 与包边界 21 另跑也通过，见 `final-arch.log`，已包含在第 50、52 组中，不加总。平台限定跳过两项，分别是 Linux 深目录句柄和 Windows 父目录 ACL。
- 首轮第 47 组 580 过、1 跳、6 败，第 50 组 511 过、2 败。测试环境刻意不提供可交互 shell，影响临时 Git 仓库的工作区测试和中止测试。复跑指定 `fixture-command`，拒绝交互终端、登录参数及非清单命令，写操作只准在本次临时目录，固定命令不读用户初始化。第 67 组第一次 19 过、1 败，长文件采集时写入桩已经退出，整组单跑通过。第 53 组首次 464 过、5 败，包含 3 项固定 shell 调用、隔离 HOME 在 Seatbelt 允许写入的临时根中、MCP 夹具内部 5 秒超时。复跑将 TMPDIR 移至本次单独创建且不在沙箱可写根内的系统临时目录，使用同一固定命令清单。未修改测试阈值或 CI。初始日志为 `initial-{47,50,53,67}.log`。
- 补跑第 19 组时，同样的隔离设置拦下后台等待测试所需子进程，278 过、6 败，见 `initial-19.log`。确认测试源码后仅给该分片指定 `fixture-park`，核对临时目录和固定参数，直接执行测试的 sleep、Node 定时器或仅绑定 127.0.0.1 的短期服务。复跑全部通过。第 53 组在原超时下整组通过，包含直连和第二设备中继的混合输入、工作区文件和迟到读取。所有最终结果以下表为准。

| 实际分片 | 通过 | 跳过 | 失败 | 核查重点 |
| --- | ---: | ---: | ---: | --- |
| 19 | 284 | 0 | 0 | 消息、队列、提问和权限协议 |
| 20 | 243 | 0 | 0 | 原生子任务的身份与指令 |
| 29 | 544 | 0 | 0 | PTY 归属、结束、历史 |
| 32 | 433 | 0 | 0 | 手机分发、子任务、审批和恢复 |
| 34 | 296 | 0 | 0 | IPC 与 PTY 契约 |
| 40 | 210 | 0 | 0 | 桌面终端面板与工作区 |
| 47 | 586 | 1 | 0 | 房间、工作区和 V2 服务 |
| 50 | 513 | 0 | 0 | 附件及架构预算 |
| 52 | 460 | 0 | 0 | 手机草稿、Markdown、Mimi 和包边界 |
| 53 | 469 | 0 | 0 | V2 认证、跨设备、文件、步骤逆序 |
| 55 | 481 | 0 | 0 | 暂存与授权 HTTP |
| 56 | 449 | 0 | 0 | 手机认证、远程连接和撤权 |
| 60 | 910 | 0 | 0 | 移动 Web 状态、子任务、提问与回执 |
| 61 | 40 | 0 | 0 | Web 会话读取 |
| 67 | 20 | 0 | 0 | 长转录恢复 |
| 74 | 84 | 0 | 0 | 队列和房间权限 |
| 76 | 601 | 0 | 0 | 真实临时 Host、合成 CLI 房间与附件归属 |
| 81 | 253 | 1 | 0 | 桌面 Host、传输、文件权限 |
| 手机本地 | 157 | 0 | 0 | 25 个文件 |
| 本地 TLS | 2 | 0 | 0 | 账号连接和设备中继 |
| **合计** | **7035** | **2** | **0** | **18 个 CI 分片 6876 过，另加 157 和 2** |

可按 `git log a4cff707c..HEAD` 复核本批提交。仓库内只提交本组源码、测试与本页，工作树和分支保留。验收后已关闭本次回环静态服务。
