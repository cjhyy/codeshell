# 0.14 后手机工作会话复审与交付记录

2026-12-15，B03a 独立复审及 B03b。以下结论只适用于本地候选。主线仍标 `0.13.0-rc.1`，未发布。日志和截图均相对本工作树下未提交的 `artifacts/b03b/`。

## 复审输入

- 本次独立树为 `.worktrees/drive-codex-2mx6fvgl`，分支为 `codex/mobile/post014-goals-state-2mx6fvgl`。按 AGENTS.md、CODESHELL.md 查状态、分支与工作树，初始干净。执行 `git fetch origin main` 得到 `e30110322546a847055ce9be9bcdabc0c1114126`，由 FETCH_HEAD 新建无跟踪分支，`git merge --ff-only d51a551c731e9a19540306d18e1350655453fe32`。共同集成 `0bf4954d65d5d70616eb24515c59a217492a00fd` 含所抓主线和另外 94 个提交，无输入漂移。
- `git merge-base 420085da6 d51a551c7` 为 `420085da66b204a11df722af8fe89bd99050cecc`。`git diff 420085da6...d51a551c7` 的 52 个文件，增加 2809 行、删除 687 行，固定在 `review.diff`。按手机控件、Web 发送、Server 校验、Host 分发、worker 与模型边界复核。以 [B03a 记录](post-014-mobile-session-p0.md)、[此前 Host 审计](post-014-mobile-host-audit.md)、[能力 PRD](mobile-conversation-capabilities-prd.md) 及 [路线图](roadmap-0.12.0-20261203.md) 的后续记录为对照。
- 单会话，未委派或切换模型。运行环境未提供可独立确认的精确 Astra 子型号。Node 26.13.1，Bun 1.4.5。HOME、TMPDIR 位于 `/private/tmp/cs-2mx6fvgl.XXXXXXXX/{home,tmp}`。初次冻结检查遇到工作树预置的依赖链接，Bun 报告 972 项无变化，见 `initial-inspection.log`。中止首次构建，仅解除本树预置链接，在独立缓存及本树独立安装根 946 包和 App 559 包，再重新构建。未向其他树安装或改锁文件。
- 所有账号、图片、文本、会话、CLI 与模型应答均为合成夹具。网络限本地测试及依赖、Git 获取。未运行用户应用、真实代理或账号，未推送、开 PR、合并、发版或安装到设备。保留工作树。未修改总表、CI、通用 renderer、engine.ts、通用 Goal 生命周期及外部运行时实现。M4、M5 留给下一批。

## B03a 的销账边界

| 项 | 实际路径和复验依据 | 本地结论 |
| --- | --- | --- |
| U1 | `composer.ts` 用已授权工作区的技能和插件目录，显式选择携带名称和带签名的版本，分发时重新发现并核对文件与正文。`handle-client-event.test.ts` 覆盖显式 V2 命令、停用或变化、字面参数、撤权。项目 `/loop` 仅空闲接收，单独设置 `disableGoal`，不创建或继承已有目标。 | 原生显式命令通过。普通文本不由手机猜成命令。独立 CLI 无可靠目录，压缩另属维护入口。 |
| U2 | `composer-options.ts`、`composer-mode.ts`、`RoomModeAuthority`。手机分原生和独立 CLI 风险提示，提权要经过 Host 确认，单次凭证和变更后复核。拒绝、待批、忙碌、授权改变、旧字段绕过见 `final-model3.log`、`final-ci.log`，界面见 `screens/320-{mode-confirm,room-mode}.png`。 | 生产授权路径配受控确认结果通过。未点击真实桌面窗口。 |
| U3 | `native-model.ts → dispatch-session-input.ts → ChatSession → runWithTurnModel`。真实 worker 调用受控 fetch，捕获实际端点、强度和后继桌面请求。队头阻塞后为 thinking/high、thinking/low、normal/low，失败后 normal/medium。用户中途改为 later 后仍保留。将同键换到新端点，已排任务拒绝，新端点零调用。两个独立冷进程分别验证 thinking/low 与 later/medium。见 `final-mixed3.log`、`final-model3.log` 和 `final-core.log`。 | 可核对配置的原生连接通过。独立房间只有房间级模型，未虚构逐条强度。 |
| M1 | `room.check` 经验证设备和查看者到 `host/rooms/phone.ts`、运行时及 RoomManager。`codex-session-agent.test.ts` 启动本地受控写入者，同一线程两设备。区分逻辑打开和物理占用，错线程拒绝，占用检查不接管也不启动模型，持有者释放后用户才可显式接续。旧 Host、断线及迟到回包由 Web 和 Server 组复验。 | 本地通过。`cli-session-smoke.mjs` 在 320 和 390 宽度实际滚到首尾并核对可见区域，见 `screens/320-observing-{oldest,latest}.png`。 |
| M2 | 经两批真实本机 HTTP PUT 和生产上传票据，三张不同的红、绿、蓝 PNG 首次拒收，旧票失效。保留原稿、原 ID 和顺序，释放后先桌面发送再手机重试，故意断线和延迟回执。受控 Codex 进程收到桌面一次、手机一次，手机内容和三图字节逐一匹配，重放及冷 RoomManager 未再执行。换设备、正文或线程不能确认原消息。见 `final-host.log`、`final-server.log`。 | 修复不明回执期间仍可编辑导致原身份脱离的问题。横滚到第三图，打开、移除、再添后拒收与核对通过，见 `screens/320-{third,removed,refusal,unknown-images}.png`。横滚由浏览器驱动，未验手指触控。未保存未发照片，系统杀进程后不能承诺恢复。 |
| OT-2 | 本地 #567 为 `148365036`。终态只触发核对。分离 Host 按设备、正文、附件及完整证据区分已收、确实缺失和未知。V2 只查原 `getInputReceipt`。缺失保留手动重发，未知继续核对。`phone.test.ts`、`roomRecovery.test.ts`、`mobile-message-draft.test.ts` 和 `chat-settings-smoke.mjs` 复验。 | 修复已确认后顶部仍报送达不明的矛盾。接受后清稿一次，未自动重发，旧 Host 没有充分证据时不猜。 |

## M3　持久目标

1. `＋` 中的「追求目标」由当前授权选择的 `composer.read` 声明。正文同时写目标和验收条件。选中和取消均不发送，取消保留正文。已有目标显示继续或替换，已暂停时由原有目标面板恢复。替换要求已读的 ID 和版本。下一条普通消息没有创建意图。更换项目、连接、设备、目标或会话时旧签名失效，空白会话替换不搬运意图，冲突重新读取。见 `screens/320-goal-{draft,options}.png`。
2. 严格沿用 `session-v2/sessions/submitInput`、`getInputReceipt`、`operationId` 及 `inputId`。手机专有 `goalInput` 纳入整条意图摘要，旧发送路径不接受。回执确认输入和 turnId，目标 ID、revision、正文和暂停状态由关联的 `goal.state` 及目录读取。回执可以早于落盘，所以还在选中会话的 stateVersion 改变时重读。未扩展通用 V2 方法结果，已发布 schema 快照测试通过。
3. 原生路径通过 Host `goals/read`、手机选择授权、`agent/run.goal` 或已有 `goalContinuation`，在排队领取时再比对 `mobileGoalBase`。真实 worker 的合成请求在模型边界暂停，测试读取同一会话 `goalLifecycle.config.objective`、ID、阶段与版本。托管外部路径只在已有运行时、受信根、所有者、工具和 `canResumeGoal` 均可证实时开放。走既有 `control.send`、`beforeInput` 与外部 Goal RPC，未启动替代运行时。通过受控 control 驱动真实 `ExternalRuntimeGoals`，新建 SessionManager 冷读同一 ID 和版本。没有可用所有者时后台读取返回不可用。独立 Codex、Claude 房间、只读、旧 Host、等待问题等无创建入口。
4. `tests/session-v2-read.test.ts` 用真实 RemoteHostManager、认证 WebSocket、Desktop Host 方法和数据库，替换物理生产者。断开、重开登记库、同设备重连查回执并重放仍只分发一次。去掉意图、换项目或设备均拒绝。真实原生执行、外部持久化和此传输测试分层进行，未把合成传输称为桌面 UI 联调。
5. **保留联合验收项。** 已验证旧版本在分发前和原生队首被拒。最终核对与底层写入间仍有异步窗口。若要求同时发生的桌面改写也具有原子保证，需由共享代码负责人在 `packages/core/src/engine/run-goal.ts` 的显式创建分支把调用方预期的空值或 ID、版本带到 `saveActiveGoal` 的同一次条件写入，并由 `engine.ts` 传递。外部同样需在 `packages/desktop/src/main/external-runtime-turn.ts` 的 `startGoal` 到 `external-runtime-goals.ts` 的 `start` 联合校验。补 `chat-session-model.test.ts`、`external-runtime-commands.test.ts`、`external-runtime-service.test.ts` 的最终落盘前阻塞与桌面先写竞态。未改这些共享语义，未将这一窗口销账。

## M6　跨会话状态与过程摘要

- V2 目录原先只给创建时间和统一来源。现在通过手机 `session.v2.reply.activity` 可选字段，随同一授权页返回项目下的来源、运行时、持久状态及 `runActivityAt`。网关从实际 worker 或受管外部运行时补当前活动证明。手机按项目 ID 归组，时间缺失时沿用创建时间。审批沿用独立的 Host 等待集。列表没有实时证明就不把旧 active 状态画成运行中。未知值不推断，旧 Host 沿用已有显示和原始步骤。未增加会话置顶协议。
- 过程标识取同一校验过的 journal 页，按运行、执行者和工具调用 ID 计算摘要，配对开始与结果，不传参数或工具输出到附加字段。按条目 ID 去重，同名并行调用、逆序结果、单个失败均可区分。统计调用次数，不能据此推算文件数。保留可展开条目和最终回复。相同设备重连保留与只读窗口对应的步骤，清掉旧活动标志，换设备重新建立映射。缓存最多 1024 个步骤条目标识，超出或身份不足时回退原始条目。历史与实时窗口分开读取。未改变 Mimi 聊天气泡的本人、Mimi 回复及附件过滤，审批仍在最近活动。
- `tests/session-v2-read.test.ts` 复验真实目录、日志、重新打开存储、拒绝授权、相同调用 ID 的两个执行者和重复输入页。`room-approval-smoke.mjs` 的 `screens/320-directory.png` 可见同项目两项运行、一项同时待审批及另一项失败。断开后切换 live 证据，旧运行标记消失。`screens/320-steps.png` 显示读取两次、失败一次以及一份最终答复。Web、手机和 Mimi 组通过。目录、步骤、审批由不同层的夹具交叉验证，尚未在两台实体设备同时驱动真实任务。

## MO-6　未进入的房间

本地 #590 为 `4e4817fd2`。原有 `room.list(includePendingApprovals)`、`pendingApprovalIds` 和 `ccRoom.inspectApproval` 已能拿到按房间限定的请求。原生 App 在外部历史开关关闭时跳过了重连快照，只有先知道存在审批才会打开监听。现在沿已有目录接收审批，保留历史开关，不自动打开或订阅房间。生产 ApprovalBridge 在失效请求上返回 false，路由现在回传带房间和审批 ID 的 `room.error`，手机及时撤掉可操作卡片。

- `host/rooms/service.native.test.ts` 运行实际 utility 子进程，覆盖离线新增、恢复、按房间取详情及桌面先处理。`handle-cc-room-event.test.ts` 用真实 ApprovalBridge 测相同 ID、离线、拒绝、桌面先答、超时和迟到重复决定。`useRemoteApp.test.tsx` 验证多问题、过期或错误回复及双击。
- `room-approval-smoke.mjs` 断开后给两个未进入过的房间分别增加同 ID 请求，重连后先注入错房间详情。手机仅展示正确路径，先拒绝乙、再允许甲，命令各一次，打开与订阅均为零。见 `screens/320-approval-{a,b}.png`。可销账到本地受控 Host 和 RN Web，未操作真人审批。

## HO-10　流式恢复

核对本地 #481 `cf301080a`。`apps/mobile/metro.config.js` 直接解析 `packages/web/src`、`packages/web/app` 和 Core `session-v2.ts`。生产 `RemoteScreen` 已启用 V2 工作会话。`MobileSessionReads` 和 `SessionV2Reader` 通过日志页、冻结上界和按 Host、设备、项目、会话隔离的检查点恢复。旧路径仍依赖 `mobileOutputClient.ts` 与 `outputCoverage.ts`。没有恢复 build 3 每次增量带游标的假设。

- `work-recovery-smoke.mjs` 实测导出的 App。首段读取到 c3，断线期间追加，重连衔接增量。切到乙会话后再放行甲的延迟结果，乙会话无甲的正文。重新进入甲后刷新页面，通过已记住的合成电脑再次连接，读取上界 c6，目标和最终回复各恢复，未再次发送。见 `screens/320-recovery-{stream,switch,cold}.png`。这是新 JS 页面，未模拟系统杀掉原生进程。
- `output.log` 为认证 WebSocket、2 次受控模型请求、2269 帧、9059235 字节、重连、重试、撤权与损坏屏障。`external.log` 的恢复组 12 项，129 个认证查看者、6 次合成外部执行、0 次原生回退，空内存第二进程恢复 9439680 字节，另有托管和独立 CLI 生命周期测试。`final-relay.log` 使用本地 TLS、HTTP、WS 和模拟授权，不代表真实账号中继上的完整业务验收。
- 未验证 IPA、APK、真机前后台、真实推送、相册和系统进程终止。原始未发送内容及照片没有新增落盘。V2 检查点能恢复已登记输出。手机进程丢失未决草稿时，不能据此保证找回原输入 ID 或恢复重试界面；后续若要求跨进程找回未决发送，需联合评审 `apps/mobile/src/platform.ts` 的 HOST_KEYS、`mobileSessionReads.ts` 的动态 `cs.sessionInputAttempts.<hostId>.<deviceId>` 与草稿留存范围。

## 红绿证据和复跑

| 发现 | 红测日志 | 通过证据 |
| --- | --- | --- |
| 三图等待核对时仍可改写，已送达后仍显示未知 | `red-ui.log`、`red-ack.log` 各 1 个失败断言 | `green-ui.log`、`green-ack.log` 及最终 320、390 交互 |
| 目标目录与单次草稿缺口、排队后桌面更新、回执早于落盘、托管目标不可用 | `red-m3.log` 87 过 2 败，`red-queue.log` 7 过 1 败，`red-revision.log` 229 过 1 败，`red-owner.log` 73 过 1 败 | mixed3、model3、core、phone、web、v2 |
| 目录与过程缺少可归并身份 | `red-m6.log` 19 过 1 败 | `green-m6b.log` 20 过，新增 WebSocket 后 `goal-ws.log` 21 过 |
| 审批失效反馈、默认页漏掉离线审批、按钮角色缺失 | `red-mo6.log` 13 过 1 败，`approval-ui2.log`、`approval-ui3.log` 分别超时 | `green-mo6.log` 15 过，`final-ui-320-room-approval.log` 通过 |

最终守护分片 **2230 通过，0 失败，1 跳过**。含交叉覆盖，重复重跑仅取同组最后一次。唯一跳过为 macOS 上的 Windows 父目录 ACL 用例。每组对应 `final-名称.log`。Host 日志中 cron 锁错误为预期失败注入。流式脚本有临时目录 Git 探测和 React act 提醒，断言通过。

| 分组 | 通过 | 分组 | 通过 |
| --- | ---: | --- | ---: |
| mixed3 | 170 | model3 | 167 |
| server | 131 | core | 88 |
| relay | 76 | web | 346 |
| phone | 181 | journal | 72 |
| v2 | 36 | arch3 | 6 |
| host | 601 | utility | 252 |
| ci | 84 | recovery | 20 |

`bun run typecheck` 含正式构建通过，App、Desktop 单独类型检查通过。`bun run lint` 0 错误、82 条改动外警告，改动的 packages 文件 ESLint 无输出。分片检查覆盖 2965 个文件，单进程最多 57 个，239 条工作流路径及 engine-bypass 通过。最后的托管读取修正再次运行 Desktop 类型、改动文件 ESLint、两个混跑组及架构预算。`git diff --check` 通过。

离线 Expo 导出及本机无头 Chrome 共 **13 组通过，0 失败**。增强版 `cli-session`、`chat-settings` 各 320 与 390 两组，`room-approval`、`work-recovery` 各 320 一组。旧声明夹具另跑前两项及 `mimi-notices`、`display-refresh`、`session-drawer`、`phone-workflow`、`navigation`。截图位于 `screens/` 和 `legacy/`，临时本机服务已关闭。

复跑使用本树保留的 `env`、`verify`、`commands.log` 和 `ui`。先完成构建再运行读取 dist 的测试。下列脚本的日志按组覆盖，重新验收前可另存证据。

```zsh
source artifacts/b03b/env
bun install --frozen-lockfile
(cd apps/mobile && npm ci --ignore-scripts --no-audit --no-fund)
zsh "$E/verify" validation
zsh "$E/verify" host
zsh "$E/verify" protocol
zsh "$E/verify" web
bun run test:mobile-output-journal
bun run test:mobile-external-output-journal
exportweb
python3 -m http.server 19563 --bind 127.0.0.1 --directory "$E/web" &
fixture_pid=$!
zsh "$E/ui"
smoke work-recovery 320
kill "$fixture_pid"
git diff --check d51a551c7 HEAD
```

## 本地提交

| SHA | 内容 |
| --- | --- |
| `e300b11f19d7ca906b3cca094c548c9e8cece478` | 固定未决输入、窄屏滚动、第三图 |
| `4fd5501ad1408870187b12272bb2c2a43f8d3480` | 手机持久目标提交、选择版本、队首复核 |
| `af1afc7cfc8f111dc2183cc1ea833812d2a1c98b` | 核对送达后撤掉未决提示 |
| `2bfd13bf1bba9810a76e6b059b5c9e7697d88b88` | 跨会话状态、并行过程与回复归并 |
| `12891eae064430fc410bf5a0f608f38530d9e5db` | 默认 App 房间审批恢复及过期反馈 |
| `ff0216da4cfe864e079ae13b479721eee3c98f1b` | 迟到落盘刷新及认证 WebSocket 重放 |
| `411755047ad5c21b76b671e3e39fb0e2bbfb0e99` | App 离线、切换及冷读脚本 |
| `f246d8718c180e0a73f0b0d855f8f6afc2f9cd29` | 托管运行时无可用目标能力时的读取反馈 |
