# B03c 手机历史图片与聊天文件定位

2026-12-15，按[手机会话 PRD 的两项 P1](mobile-conversation-capabilities-prd.md)复核。接续 [B03a](post-014-mobile-session-p0.md) 和 [B03b](post-014-mobile-goals-state.md)。本批可登记下表中的本地证据，**MO-1 整体和 M3 最终写入竞态保持开放**。

## 基线与独立复审

在独占工作树从抓取的 `origin/main` 建立 `codex/mobile/post014-history-files-2nozghs6`，仅快进到候选。抓取结果 `e30110322546a847055ce9be9bcdabc0c1114126` 没有漂移。共同集成 `0bf4954d65d5d70616eb24515c59a217492a00fd` 比它多 94 个提交。版本仍为 `0.13.0-rc.1`。

`git merge-base` 确认 B03a `d51a551c731e9a19540306d18e1350655453fe32` 是 B03b `a051299a1eeb4ec7a59a533897fbba59ed7fb5b9` 的祖先。复审三点差量 48 文件，新增 2131 行、删除 121 行。逐项对照客户端、协议、Host 调用和回归结果。以下日志、截图相对本树未提交的 `artifacts/b03c/`，原始差量见 `review.diff`。

| 项目 | 核查到的源码与结果 | 仍需验证 |
| --- | --- | --- |
| M1 | 已有观察、写入者检查、占用拒收和显式接续。受控进程与生产房间 Host 跑过恢复、拒收、权限保留及线程选择。见组 67、74、76 和 `screens/320-observing.png` | 真实外部进程是否仍持有线程不能单由受管写入者检查证明 |
| M2 | 未决三图绑定原消息，拒收可改、失联锁定、核对只读。复现正确房间迟到认领后草稿已清而未知横幅仍在。按输入 ID 收起匹配的提示，错房间回复不结算。覆盖接受、排队、本人队列快照及查回执，见 `167669b4d` | 未新增未发照片或草稿的持久存储。杀进程后找回未决输入仍需联合确认 |
| M3 | 已有创建、继续、替换、仅本次提交。实际点按与落盘延迟测试见下文及 `6977d0810`。原生及已证明所有权的托管外部路径有版本守卫 | 最后一次检查与落盘之间尚有窗口，下一批用例见文末 |
| M4 | V2 历史补充媒体信息，独立房间增加可核验的附件引用，手机可见项取缩略图、点开取原图，PDF 保持文件。已验证直连发送、另一模拟设备经本地中继冷读 | 真实账号中继、真机和真实 CLI 未验，旧记录无足够身份时降级 |
| M5 | V2 工作会话中显式文本链接可点开工作副本，支持源码行、Markdown、错误提示和返回。直连及本地中继均验证了不同工作区的同名文件 | 无工作区的会话、旧 Host、单独 CLI 房间及 Mimi 未开放这条文件读取 |
| M6 | 目录按项目、来源、持久状态及实时证据显示。并行步骤按运行、执行者和调用 ID 合并。复现结果先到时展开丢失开始记录，`c51cc1171` 修复，重复页去重。同名工具两次、失败一次，最终答复一份 | 缺少实时证据不推断正在运行，缺少步骤身份时保留原条目 |
| MO-6 | 两个从未打开的房间离线新增同 ID 审批。重连后错房间详情被忽略，分别拒绝和允许各一次，未打开或订阅房间。真实 utility 重启、桌面先答、过期和迟到答复有回归 | 未接真实推送、真人审批 |
| OT-2 | 保留原设备队列和原输入回执链路。终态刷新能触发核对，换设备、连接、房间、线程及意图不借用旧回执。无证据保持未知，没有自动重投 | 不保证未经持久化的草稿在系统终止后可核对 |
| HO-10 | 生产导出使用 V2 检查点，离线补读、切换丢弃迟到页、刷新到冻结上界、目标与终态恢复均通过。旧路径仍走输出覆盖校验 | 页面重开和空内存进程已验，原生系统终止和前后台切换未验 |

### B03b 的回归与证据

- M2 的 `red-ui.log` 显示迟到成功后仍有 2 处未知提示，`green-ui.log` 通过，`green-receipt.log` 246 过。增强版 `cli-session` 还校验三份字节、删除再选择、拒收后原 ID 重试、错房间及正确房间回执。见 `screens/320-{third,removed,refusal,unknown-images}.png`。
- M3 复查 `composer.read`、`session-v2/sessions/submitInput`、`getInputReceipt`、`goal.get` 和 `goal.state`。只有当前授权选择声明可用时才展示输入意图。暂停目标使用原恢复入口，独立房间、旧声明、无可信外部所有者等不创建目标。取消保留正文，换选择、目标或连接后不复用旧版本。组 19 验证队首旧版本被拒，组 32 验证现存可信所有者、超时不重投及失权，组 53 用认证 WS、生产预留及登记库重开，重复意图只分发一次。
- RN Web 让成功回执先到，第一次目标读取为空，然后提高 `stateVersion` 才公布目标。手机再次读取，普通下一条没有目标意图。实际点继续、替换，校验同一个旧目标 ID 和预期版本 1、2，分别只提交一次，替换后显示新目标。见 `screens/{320,390}-goal-{draft,options,continue,replace}.png`。这是受控传输界面与 Host 分层验证。
- M6 的 `red-steps.log` 20 过 1 败，`green-steps.log` 21 过。真实重开目录的输出页交给手机归并器，再倒序和重复输入。见 `screens/320-directory.png`、`screens/320-steps.png`。MO-6 见 `screens/320-approval-{a,b}.png`。Mimi 复跑组 52、手机测试和 `mimi-notices`，保留本人消息、允许的回复及附件过滤，内部记录和审批没有变成聊天消息。

## M4 从发送到跨设备历史

候选已有 `historyAttachmentInput`、V2 条目引用、`GET /api/v1/session-attachments/content` 和 Electron 缩略图处理，无需再加文件下载服务。补齐范围如下。

1. 原生历史保留条目与附件 ID、文件名、类型和大小。可选 `session.v2.reply.activity.media` 按条目标识附带尺寸及缩略图、仅原图、普通文件或不可用状态。尺寸来自已暂存的元数据。列表投影不逐个打开源文件，读取时再检查归属、字节数和摘要。保持通用 V2 schema 不变。
2. 房间由 Host 在接受的用户行保存身份、摘要、行偏移及房间绑定。原生 CLI 转录没有可用于配对的附件 ID 时，补一条标明原序号的附件记录，不按时间、名字或文字猜配对。沿原 HTTP 接口带电脑、授权工作区、房间、线程、序号、偏移及附件 ID，通过私有 `rooms/attachment` 定位一条有界记录。检查设备、当前信任、Host、房间身份及文件内容，返回前再次核验。房间历史包仅投影记录，读字节由房间所有者提供。旧记录无可验证引用时只显示已有名称或不可用提示。
3. 手机显示范围驱动缩略图，最多 3 个并发请求。原图只在点击后请求。沿用已有解码限制，超过 2 MiB 或 4 兆像素时提示查看原图，缩略图返回上限 256 KiB。旧会话只有原来已验证的本会话路径才可在点按时读取。引用变化撤下旧预览，410 不清除其他图片，403 清掉当前授权下已显示图片。没有新增相册、未发送照片或原图磁盘缓存。
4. `tests/session-v2-read.test.ts` 用真实 RemoteHostManager、TrustedDeviceStore、HTTP、WS、上传服务、V2 预留与目录。首台设备 `prepareAttachments` 后并发 PUT 两份同名异色 PNG 和一份 PDF，在同一 `submitInput` 提交，重复请求仍只生成一批。生产物化函数输出接入受控生产者写入日志。另写一条同名桌面粘贴图。重开登记库，第二个设备通过本地 native relay 换取模拟授权并冷读。逐项比对缩略图和原图字节，验证 PDF 不能取图、其他条目、会话、项目、删除和设备撤权。1 像素样本的缩略图函数使用等字节替身，未运行 Electron 原生缩放器。
5. `codex-session-agent.test.ts` 的合成 app-server 跑真实房间写入、三张图和冷读，核验每份图及错误线程、序号、偏移和工作区。房间 HTTP、NativeRooms 与冷读分层测试，未把它们计作一次真实 CLI 中继全链路。手机默认 PDF 显示为文件，本批未验证 iOS 原生 PDF 阅读器。

`red-m4.log` 先复现媒体元数据缺失，`red-room-revoke.log` 复现私有读取没有独立拒绝失效设备。修复和强化回归对应 `d890cea18`、`4c9a9e15c`、`8a014e4f6`、`4c17c1e02`、`b913b303a`、`106421f13`。房间初测曾硬编码错误序号，已改为从真实接受行取序号，该次失败未计作产品缺陷。旧聊天模拟端曾返回超过上限的伪缩略图，现分别提供缩略图与大图并保留大图字节断言。

截图见 `screens/{320,390}-{mixed,original-0,original-1,deleted-image,revoked-images,room-picture}.png`。断言包括视口外图片和 PDF 均未主动取图、两张图片数据不同、切换后旧图片消失。

## M5 原消息定位工作区文件

- 候选的普通 Markdown 链接原先只打开 HTTP(S)。新增可选手机声明 `auth.ok.workFilePreview = 1` 和由 `session.v2.read` 承载的 `session-v2/sessions/readWorkspaceFile`。沿用会话读取连接及授权，无单独通用文件端点。旧 Host 未声明能力时显示升级提示，不发送未知方法。
- 点击时使用原条目的 hostId、projectId、sessionId、itemId、after、解析工作区和显式目标。Host 重读公开消息，校验当前会话实例、工作区、项目授权和原文链接。只允许工作区内支持的 UTF-8 文本，最多 512 KiB。拒绝越界、符号链接、隐藏路径、无授权链接和二进制。通过工作区句柄读取，复核文件身份、修改和授权。未把自然语言、代码示例或任意客户端路径当作文件许可。预览内不递归读取本地链接或图片。
- 支持绝对、相对、中文、空格、百分号编码、`:35` 和 `#L35`。无行号 Markdown 默认排版，带行号显示源码、行号、高亮及可横向查看的长行。超出范围仍能阅读。关闭不重建聊天列表。断开、删除、撤权各有明确提示和返回入口，切换或关闭后旧响应不能回填。HTTP(S) 沿用原处理，测试拦截外部打开动作。
- `red-m5.log` 为旧 Host 拒绝该请求，`red-link.log` 为未解析带空格目标。实现见 `8f5e12988`。组 53 在两个临时工作区用不同内容的同名 TODO、未提交中文文档，分别经直连和本地模拟中继验证修改、删除、身份替换、无链接、越界、链接跳出和错误类型。另以真实 Web 读取器和 Host 方法延迟返回，覆盖换会话、断开、撤权、旧声明。
- `history-files` 实测在非零聊天滚动位置填入半句草稿，目标行在视口内且背景有别于相邻行，关闭后草稿相同、滚动偏移差小于 3 像素。切换后打开第二工作区同名文件，再放行第一工作区响应，最后断开连接。见 `screens/{320,390}-{line35,markdown,overflow,missing,denied,return,other,disconnected}.png`。
- 只对可回查的单条工作消息正文及其详情开放。跨多个流片段且没有完整公开消息的链接、引用式 Markdown 定义、历史工作区缺失的记录均不猜测。内容取点击时的工作副本，不复原历史文件版本。

## 复跑与计数

本树独立安装，仓外临时 HOME、TMPDIR 和缓存。根目录 Bun 1.4.5 冻结安装 946 包，手机按自身 lockfile 用 npm ci 安装 559 包。没有修改锁、CI、总清单或总台账。测试只用临时目录、环回传输、合成图片和受控程序。本地复跑脚本及日志保留在本树，不随提交传播。

| 实际 CI 分组或隔离测试 | 通过 | 跳过 | 范围 |
| --- | ---: | ---: | --- |
| 19 | 284 | 0 | Core 协议、目标版本、队列 |
| 32 | 432 | 0 | 手机分发、外部控制、审批、历史恢复 |
| 47 | 586 | 1 | Host 房间、工作区文件、V2 |
| 50 | 513 | 0 | 附件及架构预算等 |
| 52 | 460 | 0 | 手机草稿、Mimi、包边界 |
| 53 | 469 | 0 | V2 注册、消息与文件、认证传输 |
| 55 | 481 | 0 | Server 暂存、桌面 Web HTTP |
| 56 | 449 | 0 | 手机认证、连接、上传、撤权 |
| 60 | 909 | 0 | Web hooks、归并、房间、选中与恢复 |
| 61 | 40 | 0 | Web V2 读取器等 |
| 67、74 | 20 + 84 | 0 | 转录长文件、手机队列和房间模式 |
| 76、81 | 601 + 253 | 1 | 分离 Host、utility、传输和权限 |
| phone、relay | 156 + 2 | 0 | 手机本地测试、独立本地 TLS 中继连续性 |
| **合计** | **5739** | **2** | **最终失败 0** |

跳过项是 Linux 专用深目录句柄及 Windows ACL。架构预算另跑 6 过、包边界另跑 21 过、房间历史及管理器另跑 72 过，均不重复计数。使用 `bun run test --shard N` 读取真实 CI 计划和 guarded runner，详细日志见 `final-N.log`、`final-phone.log`、`final-relay.log`、`narrow-check.log` 和 `room-manager.log`。

首次混跑失败保留在 `initial-{52,53,67}.log`。

- 52 组 447 过、13 败。当前树初始依赖链接留下未跟踪的空目录 `packages/arena`，12 项清单枚举失败。确认空且未跟踪后将其保留在本树证据目录。另 1 项确为房间历史包多引入 3 个文件模块，改为所有者注入读取函数，未放宽包边界测试。
- 53 组当时 467 过、1 败。临时 HOME 随 runner 落在 Seatbelt 可写临时区，使用独立仓外临时根后，单项和整组均通过。其后增加迟到响应测试。
- 67 组 19 过、1 败。并行时长文件采集 2049 ms，超过 2000 ms。单独复跑整组通过，未更改阈值。

`bun run typecheck` 含构建、`bun run typecheck:tests`、`bun run --cwd apps/mobile typecheck` 和 `git diff --check` 通过。`bun run lint` 0 错误、82 条改动外警告，改动的 packages 文件单独 ESLint 无输出。engine-bypass 通过，分片覆盖 2965 文件，最大进程 57 文件，239 条工作流路径有效。

HO-10 两项独立 smoke 均通过。原生 2 次受控模型请求，2269 帧，恢复 9059235 字节，包含认证 WS 重连、冻结上界、重复输入、损坏屏障、项目和设备撤权。外部恢复 12 项，129 个认证查看者、6 次合成执行，恢复 9439680 字节，原生回退 0 次。托管与独立房间生命周期另有 8 和 9 项。见 `final-output.log`、`final-external.log`。临时根无 Git 仓库的探测输出及 React 测试 act 警告仍可见，进程退出码和结果断言均成功。

离线 Expo 生产导出配合本地无头 Chrome，共 15 组通过、0 失败。增强版 history-files、chat-settings、cli-session 各 320 和 390 两组，room-approval、work-recovery 各 320 一组。另跑旧声明的 chat-settings、cli-session 和五组原有界面。日志见 `final-screens-*.log`、`final-legacy-*.log`。流式恢复图见 `screens/320-recovery-{stream,switch,cold}.png`。使用模拟 WS/HTTP 的 RN Web 与上面真实本地 Host 传输各自断言，不把它们合称为真机端到端验证。

```zsh
source artifacts/b03c/env
bun install --frozen-lockfile
(cd apps/mobile && npm ci --ignore-scripts --no-audit --no-fund)
bun run typecheck && bun run typecheck:tests && bun run --cwd apps/mobile typecheck
bun run lint && bun run lint:engine-bypass && bun run lint:test-shards && bun run lint:workflow-test-paths
zsh "$E/verify" 19 32 47 50 52 53 55 56 60 61 67 74 76 81 phone relay arch
bun run test:mobile-output-journal
bun run test:mobile-external-output-journal
exportweb
python3 -m http.server 19617 --bind 127.0.0.1 --directory "$E/web" &
fixture_pid=$!
zsh "$E/ui" history-files:320 history-files:390 chat-settings:320 chat-settings:390 cli-session:320 cli-session:390 room-approval:320 work-recovery:320
zsh "$E/ui" chat-settings:320:legacy cli-session:320:legacy mimi-notices:320:legacy display-refresh:320:legacy session-drawer:320:legacy phone-workflow:320:legacy navigation:320:legacy
kill "$fixture_pid"
git diff --check a051299a1 HEAD
```

## 下一批联合验收

1. **M3 最终条件写入**。原生由 `packages/core/src/engine/engine.ts` 传递调用方预期的空目标或目标 ID 与版本，在 `packages/core/src/engine/run-goal.ts` 显式创建与 `saveActiveGoal` 的同一次条件写入中比较。外部从 `packages/desktop/src/main/external-runtime-turn.ts` 的 `startGoal` 到 `external-runtime-goals.ts` 的 `start` 保留同一预期，联合审核生命周期和旧所有者退场。以上共享区域本批未修改。
2. 在 `chat-session-model.test.ts`、`external-runtime-commands.test.ts`、`external-runtime-service.test.ts` 增加最终写入前的可控阻塞。覆盖手机预期为空时桌面先建、继续和替换时桌面先编辑、换 ID、先暂停或清除。再放行原手机请求，读取磁盘和冷启动状态，桌面先写应保留，旧版本不得覆盖或误续。重放同一 operationId 和 inputId，核对回执唯一且不二次执行。再测反向先后、新旧所有者切换和未收到回执即断线。
3. 将 `auth.ok`、`session.v2.read`、`/api/v1/session-attachments/content`、私有 `rooms/attachment` 与真实账号中继接在同一流程。双设备重新配对、连接续期、同名多图及 PDF、真实桌面截图和 Electron 缩略图、超大图、CLI 断开后重开、权限中途撤销与项目重挂都要核对。无可信绑定的旧转录继续降级。
4. iOS 与 Android 实机补相册、系统 PDF、窄屏长行、后台和系统杀进程、推送离线审批。联合复核 `apps/mobile/src/platform.ts` 的 HOST_KEYS、`cs.sessionInputAttempts.<hostId>.<deviceId>` 与草稿保留边界。此次未连接真实账号服务、真实 CLI 或使用个人会话、相册与文件，未装机、推送、开 PR、合并或发版。
