# 0.14 后手机会话独立复核与 B03a 交付

2026-12-15，本地复核。接续[手机 UI](post-014-mobile-ui-audit.md)和[手机 Host](post-014-mobile-host-audit.md)，按[手机会话 PRD P0](mobile-conversation-capabilities-prd.md)与[路线图 D17、OT-2 及已合入说明](roadmap-0.12.0-20261203.md)验收。范围到当前产品已声明的能力与隔离夹具。未改总表。

| ID | 本批可核销范围 | 仍有限制的场景 |
| --- | --- | --- |
| U1 | 已授权原生会话的显式技能、插件与项目 `/loop`，拒绝失效目录，重查幂等 | 独立 CLI 没有可验证目录。`/compact` 是独立维护操作 |
| U2 | 原生与绑定的可写房间按类型确认，拒绝、撤权、重连及换目标 | 未操作真实用户的电脑确认窗口 |
| U3 | 已证明支持逐条强度的原生连接，覆盖多生产者、排队、失败、取消、连接漂移和冷启动 | 独立 CLI 仅有房间模型。无可靠逐条强度的连接不声明该能力 |
| M1 | 双端观察、占用拒收、检查和显式接续，保留原写入者与原权限边界 | 检查只能认出受管写入者，不能保证外部 CLI 已释放 |
| M2 | 同一 Codex 线程桌面首轮与手机三图跟进，拒收后释放、原样重试、失联核对、重复及冷读 | 图片字节验证到本地模拟 app-server 的模型输入边界。手机进程被杀后未发送照片的恢复未实现 |
| OT-2 | 保留 #567 的原设备队列结算，修补分离 Host 接线与 V2 草稿核对 | 缺少权威记录、授权或未决预留时仍为未知，禁止自动重投 |

## 复审输入与隔离

- 工作树 `.worktrees/drive-codex-2ltqjv53`，分支 `codex/mobile/post014-session-p0-2ltqjv53`。按 AGENTS.md、CODESHELL.md 先核对分支、工作树与状态。本树初始干净。执行 `git fetch origin main`，从 FETCH_HEAD 用 `--no-track` 新建分支，再 `git merge --ff-only 420085da66b204a11df722af8fe89bd99050cecc`。
- 主线 `e30110322546a847055ce9be9bcdabc0c1114126`，与共同集成 `0bf4954d65d5d70616eb24515c59a217492a00fd` 左右计数 0 / 94，无输入漂移。包号 `0.13.0-rc.1`。两批 merge-base 为 `4359cb78a8ee67022ef9dcd55cd0bb13aa702f4b`，固定 `git diff 4359cb78a...420085da6` 共 41 文件，存于 `artifacts/p0/review.diff`。本批补丁从 420085da6 起算。
- Bun 1.4.5、Node 26.13.1。只在本树独立安装冻结依赖，根目录 `bun install --frozen-lockfile`，手机目录 `npm ci --ignore-scripts --no-audit --no-fund`。HOME 与 TMPDIR 分别在 `/private/tmp/cs-2ltqjv53.XXXXXXXX/{home,tmp}`。每个 Bun 分片再用仓内守护器隔离。单会话完成，没有委派或切模型。会话没有可独立核验的精确 Astra 子型号标识。
- 下文日志和截图均相对本树未提交的 `artifacts/p0/`。WebSocket、HTTP、模型与房间测试分层运行。所有输入、图片、用户、凭据、目录及历史均为临时夹具。没有读取客户照片或私有日志。

## A　U1–U3 独立复核

### U1　入口、显式执行与撤销

`main/shell/mobile-gateway.ts` 开启能力，`server/src/mobile-remote/remote-host-manager.ts` 在认证和配对时声明。生产校验器按连接附上设备与查看者。Web 的 `useComposerCatalog` 与手机 `SessionChatControls` 只使用当前声明、连接代次、目标和请求。断线、重选、设备或运行时改变时丢弃旧目录。旧 Host 保留普通文字、已有的整条连接或房间模型入口。托管外部运行时不能借用同 ID 原生会话的目录。

- `apps/mobile/src/composer-options.ts` 过滤不完整版本及歧义候选。选中只填入草稿，改变首词撤销，普通文本不隐式转命令。`main/mobile-remote/composer.ts` 重读工作区技能与插件，`dispatch-session-input.ts` 物理发送前复核选择、设备、授权和目录版本。V2 将选项纳入输入摘要，已接收的重放只读回执。过期选择不能静默改成普通消息。
- 对照 `desktop/src/renderer/ChatView.tsx` 的内置项与 `ChatView.plugin-commands.test.tsx`。项目确有 loop-mode 才允许显式 `/loop`，要求空闲，按原语义展开且 `disableGoal: true`。保留原文，插件不能遮蔽内置名。`/compact` 走 `agent/query` 的会话维护分支，见 Core `queries/sessions.ts`，桌面也依赖独立处理器。当前 V2 用户输入没有对应的维护授权、执行结果和幂等契约，未把它包装成提示或自动执行。独立 Codex、Claude Code 房间未发现可校验的命令清单。
- `u1-red.log` 为 8 过 1 败，`loop-red.log` 为 71 过 1 败。回归见 `composer-options.test.ts`、`handle-client-event.test.ts`、`session-v2-input.test.ts` 和 `final-model.log`，覆盖手打、显式调用、正文及占位符、读取中撤销、重放、忙碌和 Goal 隔离。

### U2　完全访问与权限边界

`SessionChatControls.tsx` 过去对普通会话也显示 Codex 沙箱提示。`u2-red.log` 为 8 过 1 败，修复后 9 过。现在按确认对象选择 `phone-messages.ts` 的中英文风险说明。普通会话说明电脑确认后会跳过工具审批、可能修改文件或执行命令。Codex 说明沙箱和工作区外影响，Claude Code 说明重启和跳过审批。320 宽普通确认图已目检，未出现 Codex 字样。

原生沿用 `MobilePermissionModes`、电脑确认、一次性版本及再次核对。独立房间经 `host/rooms/phone.ts` 和 `RoomModeAuthority.inspect/openSession`，继续检查外部会话、目录、修订、可写状态、审批和队列。旧 Host 缺少声明时隐藏。拒绝、迟到结果、换目标、重新认证、重复回执和旧 setter 都不能自行提升权限。证据在 `final-web.log` 的 composer 与审批回放、`final-mixed1.log` 的 work approval、`final-ci.log` 两个 room-mode 文件。电脑决策由夹具注入。

Mimi 只读复核了推送先到、分页补齐、同文不同 ID、迟到页、修订、隐藏页、附件和工作链接。`apps/mobile/tests/mimi-{chat,conversation}.test.ts`、`tests/mobile-mimi-chat-parity.test.ts` 和混跑覆盖隐藏行及非用户可见行过滤。本批未修改桌面 Mimi。

### U3　单轮模型不污染后继

| 可复现的问题 | 红测记录 | 修复后观测 |
| --- | --- | --- |
| 手机 high 后桌面普通轮仍用 thinking/high | `u3-desktop-red.log` 71 / 1 | normal/medium |
| 运行中持久连接身份丢失 | `u3-repro.log` 71 / 1 | 运行中仍保存 normal |
| 原先桌面明确选择的 low 被默认 medium 覆盖 | `u3-sticky-red.log` 70 / 1 | 后继 normal/low |
| 冷 worker 首轮是手机覆盖时，启动键 normal 抹掉了会话 later | `u3-cold-first2.log` 71 / 1 | 两个独立 Bun 进程先 thinking/low 再 later/medium |

1. 删除 `native-model.ts` 的 bridge 返回键补偿。`composer.ts` 校验目录修订与枚举，发送前重算，Host 只交付键、显式强度及连接摘要。`protocol/dispatch.ts` 要求有会话、输入 ID 和预留 token，且与普通 model、effort、configuredModel 互斥。原生输入经 `server-run-controls.ts → ChatSession` 按队列保存副本。普通 `agent/run` 继续沿用原模型切换语义。
2. 队首 `engine/turn-model.ts → ConfiguredTextModelBinding.prepare` 解析当前配置，复核端点、凭据身份、实际模型、请求字段和工作区配置。领取时再核验会话及指纹。显式强度不随排队期间的默认强度改变。只在进程内传一次性选择，`run-session-open.ts` 在领取的同一 CAS 保存原会话模型、供应商和连接 ID。未写入一次性模型或密钥到默认设置。冷启动优先恢复会话身份，显式切换仍生效。结束时恢复原连接及已明确选择的强度，再应用排队期间用户的新选择。
3. `handle-client-event.test.ts` 从真实手机校验和分发取得参数，经内存传输、AgentClient、AgentServer、ChatSessionManager、Engine 和可变模型池，在受控 fetch 读取带工具请求的实际 URL 与 `reasoning_effort`。阻塞队首后排 high、low、普通，改默认强度为 low，依次读到 thinking/high、thinking/low、normal/low。模型失败后 normal/medium。运行中主动切 later，再把已排队 thinking 同键换端点，该轮拒绝，changed 端点零调用。重复 ID 零新增请求，取消后仍为 later。重建 worker 和 `tests/fixtures/mobile-turn-worker.ts` 两次独立进程共用临时会话，项目默认仍是 normal。见 `cold-process.log` 和最终两轮混跑。
4. 实测带工具的 OpenAI Chat 请求在 `noEffortWithTools` 模型会省略强度，见 `u3-debug.log` 与 `llm/providers/openai.ts`。只声明确能携带逐条强度的通道，枚举来自 Core。房间的 `codex-session-agent.ts`、`codex-room-launch.ts` 与 `claude-session-agent.ts` 仍按房间模型启动。未虚构 CLI 逐条参数。未修改 Core 的 `engine.ts`、`protocol/server.ts` 或 `session/session-manager.ts`，没有待接入这三个文件的必要改动。

## B03a　M1、M2 与 OT-2

### M1　观察、写入者和接续

- 原有 `RoomManager` 已有观察、显式接管与写入归属检查。新增 Core `protocol/mobile-remote-types.ts` 的可选 `roomRecovery: 1`、`room.check → room.checked` 与关联的拒收原因。真实认证 WebSocket 覆盖新旧声明和 Host 附加身份，`mobile-client-event-validator.ts` 拒绝客户端自带身份或把核对当排队。旧 Host 不发新探测，超时、掉线和失去声明均不能回退为一次发送。
- `host/rooms/phone.ts` 在只读核对前后检查当前设备、查看者、房间及线程。忙碌或待批、占用、未发现受管写入者、无法判断分开表示。`runtime.ts` 复用受管外部会话、房间进程及 `codex-thread-writer.ts` 的物理线程身份。`RoomManager.hasConnectedThread` 避免把逻辑房间已打开当成本端已经持有线程。检查不启动或抢占进程。外部未登记写入者仍可能在恢复阶段拒绝。对明确的 thread/resume 冲突，`phone-events.ts` 返回关联的 `writer_occupied` 与诊断，已交付或存疑的输入不能由此改判拒绝。
- `PhoneConversation.tsx` 只读展示原窗口继续、等待释放、重新检查和可展开的诊断。占用期间禁接管，连接恢复和检查均不自动接管。用户明确确认后走 `phone-cc-events.ts → takeOverLinkedSessionAtHost → RoomManager.takeOverLinkedSession`，重新检查观察状态、目标、忙碌、审批、排队及写入者，沿用默认授权。可写房间释放后仍按普通发送处理。
- `open-red.log` 中逻辑已打开、实际未连接时误报 clear，0 过 1 败。`open-green.log` 12 过。`host/rooms/codex-session-agent.test.ts` 用一个独立受管合成进程持有同一线程，两台设备不同身份，确认错线程拒收、占用只报一次、无历史追加、原持有者仍有效。由测试夹具主动结束它后重新检查为 clear。UI 接管在 RN Web 测试，Host 权限与进程在房间测试，未接管真实用户会话。

### M2　三图与同一输入

1. `web/src/hooks/mobileInput.ts` 在上传前确定输入 ID。新 Host 的 `attachment.upload.begin` 绑定设备、房间、线程及输入，发送带预期线程。`mobile-upload-service.ts` 和 `main/desktop-host/rooms-client.ts` 在保留、领取和丢弃时复核归属。只读及线程已变的发送拒绝。直接占用拒收后释放本次已绑定的旧上传，原设备保留三图和输入 ID，手动重试可重传。保留排队、暂停和未确认输入的保护。确认后清理上传，清理回执丢失不推翻已收事实。
2. `RemoteScreen.tsx` 按 Host、设备、房间和线程隔离草稿。`useRemoteApp.ts`、`roomRecovery.ts` 和 `message-draft.ts` 绑定连接代次、当前选择、请求号及原输入。超时只可核对，重连后仍查原发送，不能让另一台设备、旧目标或迟到的不同 ID 清除草稿。迟到的正确回执只结算未改变的原稿。提交中同查看者重复沿用原结果，新查看者未拿到证明时保持未知。
3. `codex-session-agent.test.ts` 使用三份不同的红、绿、蓝 PNG。先后准备拒收与重试两批本机 HTTP PUT，使用真实 MobileUploadService 和 NativeRooms 票据，经生产校验、分离 Host 的房间入口、队列、RoomManager 和 CodexSessionRoomAgent 进入本地 Bun app-server 夹具。Native 与 Host 之间的 peer 为进程内适配器。模型输入端在 `turn/start` 校验线程，限定临时目录，逐个读取 `localImage`，逐字节按序比对全部原图。
4. 第一次占用后，三张旧票据都不能再领。释放后桌面先发，手机跟进。故意延迟响应、断开原查看者，查未决输入为未知。接收后换设备或换正文仍未知，原设备重连查到 accepted。再重放并用禁止启动模型的冷 RoomManager 从磁盘查证。物理记录只有桌面一次和手机一次，手机历史仅一条用户输入。重放可再次确认，未再执行。另由 `service.native.test.ts` 实际重启 utility，核对归属、授权与待批。
5. 红测 `p0-red.log` 为 34 过 6 败，`reconnect-red.log` 为 243 过 1 败，`release-red.log` 为 0 过 1 败，`retry-id-red.log` 显示占用后重试换了 ID。修复后分别见 `p0-green.log` 40 过、`final-web.log` 345 过、`release-green.log` 12 过和 `updated-enhanced.out` 4 组通过。组合时同查看者重复处理首次 166 过 2 败，区分在途、已收与未知后 `p0-combo2.log` 168 过。Web 输入分发拆入独立模块后 `useRemoteApp.ts` 为 3469 行，架构预算 6 项通过。

### OT-2　轮次结束时核对送达

对照 [#567](https://github.com/cjhyy/codeshell/pull/567) 的本地合入 `148365036` 与实现 `0880d121c`。保留原结算规则。轮次结束只触发查证，不证明任意输入已收或缺失。

| 路径 | 权威依据与补漏 | 测试 |
| --- | --- | --- |
| 原工作会话队列 | `host/composition/mobile-input-evidence.ts` 要求已完成、完整稳定的记录，按输入标识核对。损坏、缺口和仍在运行时保持未知 | `mobile-input-evidence.test.ts`、`turn-queue.test.ts`、`turn-queue-host.test.ts` |
| 独立房间队列 | 旧 orchestrator 已传 inputEvidence，分离 Host 的 `roomPhoneActions` 漏接。现由 `host/rooms/service.ts` 转发终态，`phone.ts` 核验授权与目标后调用 `roomInputEvidence`，结束后再验。复用 `room-input-receipts.ts`、`room-input-reservation.ts` 与 RoomManager 的完整记录索引、稳定性及预留检查，匹配设备、输入 ID、文本与附件的精确摘要。单独只读探测没有终态证明时只报已收或未知 | `phone.test.ts` 注入物理提交存疑与三种记录结果，实际队列结算。已收移除并确认一次，确定缺失变为队列 draft，仅原设备可手动重试，不完整仍 uncertain。`ot-room-red.log` 7 过 2 败，`ot-room-green.log` 38 过 |
| 新版工作会话 V2 | `RemoteScreen.ChatView` 看到 terminal 后调用草稿 verify。经 `useRemoteApp.checkDelivery → mobileSessionReads.recoverInput → session-v2/sessions/getInputReceipt`，使用保存的原设备与 SessionInputKey。`desktop-host/session-v2-methods.ts` 校验来源，`host/src/services/session-v2-directory.ts` 按会话实例、操作、输入、主体及摘要查预留。未预留才返回 missing，待确认不能按缺失处理 | `session-v2-{first-input,input-confirmation}.test.ts`、`session-v2-input.test.ts`、`tests/session-v2-read.test.ts`、`tests/mobile-message-draft.test.ts` 及 `chat-settings-smoke.mjs` |

V2 已收清稿，确定缺失保留三图及原 ID 等用户手动重发。已持久拒绝的意图保留可编辑草稿并退役该次身份。未知、掉线、查证超时或授权失效均不触发重发。房间空闲及重连也只查原输入。去掉手机依据局部历史清稿的做法。仅当前目标下本设备的非 uncertain 队列项可接过草稿。未用文本相似度、模型回复或空白历史判定送达。

## 复验与采样

最终守护分片合计 **1445 通过、0 失败、0 跳过**。这是分片执行数，含交叉覆盖及重复混跑。初始五文件混跑 167 过，见 `base.log`。每个 `final-名称.log` 有文件名、用例及 runner 汇总。

| 分片名称 | 通过数 | 内容 |
| --- | ---: | --- |
| core、core-session | 25 + 62 | agent/run、强度、项目模型、调度、取消、会话领取、连接池 |
| web | 345 | 真实 hook、目录、授权、目标切换及只读核对 |
| mixed1、mixed2 | 168 + 168 | 两轮均在同一 Bun 分片混跑五个文件，未拆组 |
| model、phone | 160 + 102 | 手机输入分发、控件、草稿、Mimi 和队列 |
| ws、host | 116 + 68 | 本地 WebSocket、校验、Host、手机房间和回执 |
| ci | 84 | 对照 ci.yml 的 Desktop 独立组，turn-queue-host 与两个 room-mode 文件 |
| room、v2、native | 85 + 55 + 1 | 写入者、上传、三图、V2 和实际 utility 重启 |
| arch | 6 | 文件上限、模块、分层、IPC 和导出预算 |

独立于上述计数的验证如下。

- `bun run test:mobile-output-journal` 和 `bun run test:mobile-external-output-journal` 均退出 0。前者有实际认证 WebSocket 重连、2 次受控模型请求、2269 帧、恢复 9059235 字节、幂等重试及撤权。后者 12 个情景、129 个认证查看者、6 次合成外部执行、0 次原生回退，第二个 Node 进程从空内存恢复 9439680 字节。见 `final-output.log`、`final-external.log`，有临时非仓库 git 探测信息和 React act 提醒。托管外部运行时与独立房间分开验证。
- 离线 Expo RN Web 与本机 Chrome。能力开启时 320、390 各跑 cli-session 与 chat-settings，4 组通过。旧声明夹具另跑 cli-session、chat-settings、mimi-notices、display-refresh、session-drawer、phone-workflow、navigation，7 组通过。含真实等待回执超时、错误 ID、迟到确认、占用检查与手动重试。浏览器使用合成 Host 事件。结果见 `updated-{enhanced,legacy}.out` 及 `final-ui-*.log`。
- 采样 `after/final/compact/320-{slash,effort,mode-confirm,room-mode,observing,refusal,unknown-images,upload-retry,uncertain}.png`、`after/final/390-*.png`、`after/final/legacy/{mimi-notices,320-chat-menu}.png`。全部留在本树，未提交。
- `bun run typecheck` 包含正式 build 和 12 个工作区，通过。手机与 Desktop 单独类型检查通过。构建有 Vite 大块提示。`bun run lint` 为 0 错误、82 条本批文件之外的警告，改动文件 ESLint 无输出。分片守卫覆盖 2965 文件，最大 57，工作流 239 条路径和 engine-bypass 通过。`git diff --check` 通过。没有修改共享 CI、锁文件或其他工作树。以上均为本地结果。

本树复现入口如下。环境脚本给出隔离目录、路径变量和守护器。执行构建时避开其他读取 dist 的测试。UI 另在 `artifacts/p0/web` 上开启仅本机可见的临时静态服务，测试结束已关闭。

```zsh
source artifacts/p0/env
bun run typecheck
bun run --cwd apps/mobile typecheck
bun run lint
zsh "$E/lint"
zsh "$E/verify" main
zsh "$E/verify" phone
zsh "$E/verify" fixture
guard $c/{server.project-model,chat-session-model,chat-session-model-effort,chat-session-cancel,server.run-start-cancel}.test.ts packages/core/src/engine/{run-session-open,engine-current-model,engine.session-open,model-connections-pool}.test.ts
guard $d/{handle-client-event,session-v2-input}.test.ts $s/turn-queue.test.ts packages/desktop/src/host/composition/mimi-chat.test.ts $d/turn-queue-host.test.ts
exportweb
python3 -m http.server 19357 --bind 127.0.0.1 --directory "$E/web" &
fixture_pid=$!
zsh "$E/enhanced"
zsh "$E/screens"
kill "$fixture_pid"
git diff --check 420085da6 HEAD
```

## 分步提交和后续依赖

| 本地提交 | 范围 |
| --- | --- |
| `ac6f157d2f1986e5a088cd79cfd8260e044a39b0` | U2 分会话风险说明 |
| `3e125f0dcc2acf8ce94eb043c1709f2eba1cb32a` | U3 领取验证及单轮作用域 |
| `526bc9dc4afa1cb56a258ce12d462ddd966fdc5d` | U1 完整目录与 /loop |
| `b0a994b3276ff5862ab4d740e04bca68c255b4db` | OT-2 分离 Host 补接 |
| `7ae7bf0df0979067b302d36d7d9bed17d4da6ca4` | M1、M2 探测、拒收、绑定、模型边界 |
| `39fb64c7d9ec1a49167e07a1c0eac0224769e1b6` | U3 冷进程首轮保持会话身份 |
| `9d0333538d1c34c062998ebb70924b68322c3f06` | M1 区分逻辑打开与实际连接 |
| `9ccc24c344ae4e45a84981b6b528a8dd1c717850` | M1、M2、OT-2 手机交互、重连与只读核对 |
| `0126ebd3bfe759f02f909ec9cea6c93d195db9b1` | M2 释放拒收上传并保留重试 ID |

下一批若需扩大验收，真机相册、App 被系统终止后的草稿恢复、账号中继与真实 CLI 需要独立授权和环境。当前本机文件随内存草稿保留，未新增照片落盘。进程重启证据覆盖 worker、Host 及房间持久回执，不能推及被杀掉的手机进程。CLI 目录及逐条强度依赖可复核的运行时契约。独立上下文压缩需要专门的权限、执行和结果入口。P1 目标、历史图片跨设备回看等不在 B03a。未推送、开 PR、合入主线或装机。
