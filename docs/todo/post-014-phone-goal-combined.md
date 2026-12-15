# 0.14 后手机与 Goal 联合验收

2026-12-15，Asia/Singapore。本页补充 [B04](post-014-mobile-b04.md)、[Goal 集成](post-014-goal-integration.md) 和 [B03b](post-014-mobile-goals-state.md)，按[手机会话 PRD](mobile-conversation-capabilities-prd.md)及[路线图手机章节](roadmap-0.12.0-20261203.md)核对。不更新总清单或台账。

## 结论与尚未关闭的范围

- **M3 联合验证通过。** 在指定集成上，原生与受管外部会话都能创建、继续和替换目标。桌面先写时，手机没有覆盖桌面结果。断线查询和原请求重放没有触发第二次执行。原生回执只证明输入已登记，受管路径的提交前冲突仍可能返回 `unknown`，见下文。
- **MO-1 保持部分完成。** 下表九项主路径有源码和夹具证据。另有可定位的共享客户端文案缺口。`packages/web/src/hooks/useRemoteApp.ts` 中新建会话超时、CLI 模型设置未确认和找不到已提交输入等本地通知仍写死中文。它们和 `event.message` 共用 `app.notice`，`RemoteScreen.WorkbenchNotice` 只收到字符串。需由共享客户端在生成通知时提供可本地化状态。手机端按文本替换会误改同文的 Host 原话，本组没有改这条通用入口。此缺口独立于签名实机验收。
- MO-4、MO-5、MO-7 / D27 已计数，本页只补回归。MO-6、U1–9、M1–6、OT-2、HO-10 不重复计数。MO-2/3、RTC、外部服务和真机推送另验，RL-8 留给签名设备、上架和发布。TG-6/7 由另一组继续，本树没有改 Goal 服务、引擎、存储或通用协议。
- **首轮测试有越界写入风险。** 第 29 分片可能改动主 checkout 的项目级 Panel 设置。后续隔离和复跑不能证明该文件未受影响。详见下方隔离记录。

## 基线与接手

工作树为 `.worktrees/drive-codex-2pslhbbh`，分支为 `codex/integration/post014-phone-goal-2pslhbbh`。保留工作树锁。接手 HEAD 为 `2ebdd735df749122370800f58bd4ad66b5693593`。起始索引无暂存，58 个跟踪文件有变动，另有 `apps/mobile/src/phone-workbench-messages.ts`。原始差异、索引、未跟踪文件及 59 项摘要保存在本树 `artifacts/phone-goal/original/`。下文路径均相对于 `artifacts/phone-goal/`，证据不进 Git。

| 已有输入 | 本次处理 |
| --- | --- |
| `405a25d0fc6442b1bae1f9c1be366d63dfaa685c`、`0bf4954d65d5d70616eb24515c59a217492a00fd` | 指定主线与本地 0.14 集成的左右计数为 0 / 37。包号仍为 `0.13.0-rc.1` |
| A / B04 `126464b2d137aa788ab1d1eea9484170f0fe7f2a` | `a8451d7c252634bad72de796a47cf1a370ba9358` 第一父 |
| B / G `82355a1a4d99598cbb22328a8d755d57e8470829` | 上述合并的第二父，含 `87b58c78b` 的写入时目标版本检查 |
| `de4bbfa63`、`dc8e9255e`、`2ebdd735d` | 已有撤权修复、真实手机 V2 联合夹具、目录分片入口。本次直接复核和执行，未重做 |

接手后观察到共享 `origin/main` 由 `405a25d0f` 前移至 `a90997e6e`。后者与 `0bf4954d6` 的左右计数为 5 / 37。本树没有抓取、另行合并、变基、切分支、推送或开 PR。结论仅适用于指定输入和本页列出的本地改动。

## M3 的两层证据

**真实本机 Host 链路。** 第 54 分片由 `tests/phone-goal/combined.test.ts` 在独立子进程运行 `apps/mobile/scripts/phone-goal.fixture.ts`，校验 JUnit，16 过、0 跳、372 个断言。手机走 `MobileMessageDraft`、`sendMobileInput`、`MobileSessionReads`，使用已认证设备经回环 WebSocket 进入 `RemoteHostManager`、Desktop V2 方法、输入分发和真实 Session 存储。原生端运行 `ChatSession` 与 Engine，模型为本地注册的固定回复。受管端使用 `ExternalRuntimeService`、进程内控制桥和受控运行时。未启动真正的外部 CLI 或访问模型服务。

| 每条路径各 8 例 | 核验结果 |
| --- | --- |
| 创建、继续、替换 | 用新 SessionManager 冷读目标正文和身份。继续沿用旧 ID，替换产生新 ID。输入记录与回执 turnId 对应 |
| 接收后丢失回执 | 断开原连接、关闭并重开 V2 目录、重新认证、查询回执。操作号与输入号相同。重放原提交仍只分发一次，模型或受控运行时调用次数不增加 |
| 桌面在保存时先创建、编辑、清除、完成 | 第二个 SessionManager 在实际保存前执行桌面写入。四种结果均与桌面胜出状态一致，手机模型调用为零。重连后再读 `readGoalInput`，分别看到桌面新正文、编辑后的正文或空目标 |

原生冲突可能已有一条输入及 `accepted` 回执，实际轮次为 `model_error`、`turnCount = 0`。受管冲突未登记输入，回执为 `unknown`，保留草稿和提示，核对后也不自动重发。不可用回执推断目标已写入。并发注入在同一测试进程内完成，跨进程写锁证据引用 G 组原记录。

**RN Web 生产界面。** `g-deep-{320,390}` 由受控 HTTP / WS 回复驱动，另核对旧能力、目标选项、继续、替换、冲突后刷新、未知送达及草稿保留。`g-recovery` 覆盖离线补读、迟到事件、页面重启恢复和零写入。真实 Host 夹具直接重读目标目录。两层分别验收，未把模拟页面描述成一台实体手机连到桌面。

## 手机界面及旧 Host

| MO-1 主路径 | 本轮验证与边界 |
| --- | --- |
| 附件 | `g-history-{320,390}` 和 `g-history-en-{320,390}` 分辨两张同名图片和 PDF。删除或失权后撤下预览和打开的正文。保留同会话草稿，不新增未发送照片落盘，不保证系统杀进程后恢复照片 |
| Markdown | `g-deep-*` 核对流式正文，`g-history-*` 核对相对路径、源码行 35、修订后重开、删除、拒绝、断线和工作区切换。项目、文件名、模型名及 Host 错误保留原文 |
| 多问题表单 | `g-room-*` 在重连后处理三个未打开房间的同号请求，允许与拒绝各归原房间，多选和自填全部回答后只发一份整表，不自动打开或订阅房间 |
| 倒计时与一直等 | `g-tools-*` 核对实际倒计时和等待操作。沿用 `5b33af79d` 的当前请求和代次核验，仅支持明确提供该能力的 Host |
| 记住授权范围 | 换代后回到本次。分别检查会话 / 目录、项目 / 目录，不扩大其他审批范围 |
| 模型与权限 | `g-deep-*` 检查强度、模式确认、深层模型连接编辑、关闭态和单选状态。旧声明与兼容输入见 `g-chat-*` 和完整分片。未提交真实模型配置 |
| Claude Code、Codex 会话 | `g-cli-*` 和 `g-cli-legacy-*` 两档宽度核对发现、恢复、接续、模式、模型、附件、拒收与重试。受控房间事件，不运行旧外部会话验收脚本。真实本机受控占用与写入者证据引用 B03b |
| 多语言 | 英文登录页等实际暮色背景加载完毕后截屏，检查白色品牌字样与暗色阴影。验证登录、注册、本地校验提示、显式中文及跟随系统。通过浏览器区域设置和前台事件切换中英文，核对账号输入、半句草稿、原连接和发送次数。共享层剩余通知见首节 |
| Panel | 手机目录、可用与停用面板标题、窄屏入口见 `g-deep-*` 和 `g-tools-*`。另用仓库 `test:mobile-panel-downloads` 的本地隔离面板和真实回环 Host 核对确认、完整字节、Range、口令轮换与撤权。未使用第三方插件 |

**B04 回归。** 终端在退出帧先于控制提示返回时使旧结束确认失效，保留末行与退出码 7。撤权并重开后末行消失，旧确认不能复活。子任务目录或正文被拒立即撤掉正文、控制句柄及在途操作，不让迟到停止回执覆盖拒绝，也不持续轮询被拒正文。窄屏重排返回、标题和刷新按钮。英文排队、等待、撤权提示与原中文 Host 拒绝理由同时核对。旧端无控制句柄时只读。离线演示检查发送、中止、两种审批、退出与重置，无额外配对写入、相机请求或外联。

## 运行条件与隔离记录

复用本树冻结的 Bun 与手机 npm 依赖，Bun 1.4.5、Node 26.13.1。根 `bun.lock` 与手机 `package-lock.json` 的 Git 对象分别为 `807febb4e` 和 `fb6fe7126`。没有安装依赖或修改锁文件。测试清空继承环境，使用树内独立 HOME、TMPDIR、配置及缓存，禁用真实代理、登录 shell、外联和真实钥匙串。执行入口与校验摘要见 `commands`、`bin.sha256`、`git-bin/sha256`。没有调用真实账号、模型或外部 CLI。仅用新建临时配置的无头浏览器访问本地夹具，没有操作用户浏览器。

为满足测试对资料目录与项目目录分离的要求，在本树 `verify/` 和同级临时目录运行部分分片。依赖使用 APFS 本地副本，3,210 个链接目标均在副本内。复制期间有两次阶段提交，首次索引比对未通过，未采用该轮结果。之后重同步，10,828 个文件校验一致。副本使用隔离索引快照及仅供文件枚举的元数据，`git ls-files -s` 和测试计划都逐字节核对。接手的 59 项均在，另有 `phone-language.tsx` 与 `session-tools-smoke.mjs` 两个本组路径。日志见 `clone`、`sync2`、`guard-index`、`candidate` 和 `evidence2`。源码验证以同一组摘要为准，源码提交后又逐一比对候选与最终源码索引的 Git 对象、文件模式和 SHA-256，见 `logs/final-source.log`。

### 第 29 分片首败与处置边界

1. 初跑 543 过、1 败。`project-panel-ipc.test.ts` 的批量绑定用例只向临时项目 A 绑定，B 也读到 `bound: true`。尽管 HOME 和 TMPDIR 在本树内，`resolvePanelAppBindingProjectPath` 手工向上查找 `.git`，并按 worktree 指针回到主 checkout。它不受 Git 的目录边界环境变量约束。`panel-app-management.ts`、`panels/management.ts` 的项目设置写入路径意味着主 checkout 的 `.code-shell/settings.json` 可能受影响。
2. 首次执行涉及 `panelAppBindings`、`panelAppPins` 以及对应的旧 `panelAppOverrides`。同文件后续测试会解绑 `fixture`，还会安装和恢复 `restore-fixture`。未直接检查或修改主 checkout，不推定最终内容，也不能保证原有同名设置未受影响。保留 `logs/shard-29.log`，此项应由有权检查主 checkout 的维护者单独核对。
3. 首次加写入边界并阻止读取外层 `.git` 后，Bun 的存在性探测仍能返回真。这次测试只在指定树内生成设置。核对时间、全部字段及唯一条目后，原样移入 `original/shard-29c-fixture.json`。该次留下的 `restore-fixture` 版本为 1.0.0，摘要 `c984258c6a71299556caa853aa3ff723456a5ebc4c12e7b509d3b8156162fd21`，只能说明第二次结果。文件引用路径试验另有 Node 路径解析失败、Bun 4 过 2 败，不作通过依据。
4. 最终通过 `shard.sb` 禁止对副本外各祖先的 `.git` 和 `.code-shell` 探测存在、读取及写入，拒绝工作树外文件写入，保留设备接口。用两个独立夹具核对实际解析根路径，原 IPC 文件 6 过，完整分片 544 过。见 `logs/bind-proof.log`、`binding-ipc3.log` 和 `shard-29e.log`。未改仓库测试、预算或分片划分。

## 本轮与前次结果

本轮使用 `bun run test --shard N` 串行执行重负载分片。定向用例走 `scripts/run-bun-test-shard.mjs`，由仓库校验 JUnit 完整性。日志名省略 `logs/` 和 `.log`。统计使用各分片最外层报告，内嵌测试及复跑不累加。

| 分片 | 通过 | 证据 | 重点 |
| --- | ---: | --- | --- |
| 29 | 544 | shard-29e | 终端、PTY、项目权限 |
| 32 | 433 | shard-32b | 手机分发、子任务、审批、恢复 |
| 40 | 210 | shard-40 | 桌面终端与工作区 |
| 52 | 460 | shard-52d | 手机草稿、Markdown、Mimi、包边界 |
| 54 | 249 | shard-54 | 含 M3 子进程 16 个场景 |
| 60 | 913 | shard-60c | Web 状态、子任务、重连及回执 |
| 61 | 40 | shard-61 | Web 会话读取 |
| 74 | 84 | shard-74 | 队列与房间权限 |
| 合计 | 2933 | 8 个完整分片 | 最终 0 败、0 跳 |

- `phone3` 为 25 个手机测试文件 161 过，`v2` 为真实 V2 读写回归 24 过，`arch` 为架构预算 6 过和包边界 21 过。包边界和第 52 片有重叠。定向 `subagent` 只选择 6 例，其余 228 例被过滤，最终第 60 片全量执行。
- `export5`、`native` 是 Expo Web、iOS、Android 离线生产导出。`web4` 为最终 UI 候选。`commands` 中 `g-*` 共 32 次退出码 0，`screens/g-*/` 有 320 宽 125 张、390 宽 121 张 PNG，清单见 `screens.sha256`。可优先看 `g-demo-320/320-demo-english.png`、`g-deep-320/320-english-model-editor.png`、`g-deep-390/390-system-english.png`、`g-deep-390/390-goal-conflict.png`、`g-child-revoked-320/320-child-refused.png` 和 `g-tools-390/390-terminal-live-exit.png`。本轮回环页面服务均已关闭。
- 前批 B04 报告的 18 片 6,876 过、平台限定 2 跳，手机 157 过、TLS 2 过，以及 Electron、受控 PTY、worker 子任务和完整重启记录沿用原文。前批跳过为 Linux 深目录句柄和 Windows 父目录 ACL。没有在本轮重跑整套 Electron 或所有历史分片。没有真实设备签名、装机、推送、商店提交或发布。

### 原始失败与复验

- 手机类型和测试初跑与根构建重叠，Core 声明和 `session-v2` 入口短暂缺失。构建完成后独立重跑通过。第一次 Expo 命令传入了多余目录参数，改在手机目录执行。首败见 `phone-types`、`phone`、`export`。
- `exit-red` 为退出时旧结束确认仍可执行，7 过 1 败，修后 `exit-green` 8 过。`deep-red`、`deep2–4` 记录单选状态没有暴露及两次覆盖区域设置导致的失败。增加可访问的选中状态，测试使用同一浏览器会话切换区域。`login-red` 复现系统切换后登录校验仍为英文，改为按本地消息键渲染。最终两种宽度均通过。
- 第 32 片初跑 429 过 4 败，涉及临时项目归属和恢复权限。将临时 Git 的向上搜索范围限制在 TMPDIR 内，完整复跑通过。第 60 片初跑 873 过 40 败、第 52 片初跑 452 过 8 败，涉及测试目录与仓库嵌套。分离副本及临时目录后第 60 片通过，第 52 片 459 过 1 败，100 轮 Mimi 超过 120 秒。再次独立整片复跑，此例 79.656 秒，保留原超时和断言。
- `panel` 的额外系统沙箱与 Chromium 自带沙箱冲突，`f-demo-320` 的额外写限制也曾阻止系统临时套接字。RN Web 使用只准回环、阻止其他用户路径写入的进程策略和隔离配置。Panel 按仓库原始隔离启动器、内建本地网络限制、允许来源列表和 Chromium 沙箱执行，`panel2` 通过。源码摘要首次复查因祖先隔离同时拒绝了本树跟踪的 `.code-shell/skills`，改用只读源码核验流程重新比对。
- 额外的 `account-relay-access.native.test.ts` 直接把文件 URL 的 `.pathname` 用作系统路径。中文 TMPDIR 变成百分号编码，外部写入被系统策略拒绝。随后试验同一目录的 macOS 文件引用路径，遇到 Node 逐段解析、导入依赖及锁路径解析错误，见 `relay-access` 至 `relay-access6`。最终 `ref-canonical/` 中的专用 Node 启动器只允许此临时入口，核对工作目录和脚本的设备号与 inode 后，将该临时目录的文件引用前缀交给原始 `realpathSync` 按物理路径解析。保留仓库源码、真实文件锁、断言和限时。此项属于有路径适配的补充测试，不计作完整第 56 片通过。没有修改其他组的路径实现。

### 最终门禁和提交

- `types-final` 为 `bun run typecheck`，含根构建、工作区及 Web 应用。`tests-types-final` 为 `bun run typecheck:tests`，`phone-types4` 为手机独立类型检查，均通过。`lint-final` 为根 lint，0 错误、82 个警告，两个改动的 Web 文件单独 ESLint 通过。`coverage` 核对 2,967 个测试文件，最大进程 57 个文件。`paths` 核对 239 条工作流路径。`engine` 和 `git diff --check` 通过。
- `relay` 是未改动的 `packages/server/src/remote-relay/relay.native.test.ts` 两项真实回环 TLS 测试，覆盖连接连续性、二进制流、权限和失效。`relay-access7` 是上述路径适配下的账号中继 HTTP / WS 两项，分别有无口令，检查一次性凭据和过期后的拒绝。两组均为合成身份。
- 已逐一确认指定主线、集成、A、B、合并点和接手 HEAD 均为本分支祖先。交接提交与最终状态由本树 `completed`、`final-git.log` 和 `HANDOFF.md` 补记。可用 `git diff 2ebdd735d..HEAD --stat` 核对本轮范围。

| 本轮源码提交 | 内容 |
| --- | --- |
| `0d6b7d7fa` | 终端退出先于控制更新时撤销待确认操作，补末行与撤权测试 |
| `1fc7556b7` | Web 子任务在拒读后撤销旧能力、在途控制与迟到回执，提供可翻译状态 |
| `78efccc59` | 接入手机工作台双语资源，翻译子任务状态，调整窄屏和单选状态 |
| `f3c85f96b` | 登录、注册、连接及本地提示跟随语言，改善登录横幅可读性 |
| `f0baae3a4` | 深层工作台设置、模型、附件、Mimi、历史、诊断与草稿回归 |

本轮没有改动其他工作包、依赖锁、CI 配置、门禁预算或总台账。工作树及证据留在原地。
