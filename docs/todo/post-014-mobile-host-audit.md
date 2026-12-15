# 手机输入区与 Host 复核

2026-12-15。仅接续 [上批手机核查](post-014-mobile-ui-audit.md)，不改原记录和总表。

## 实现前核对的最小能力矩阵

| 目标 | U1 | U2 | U3 |
| --- | --- | --- | --- |
| 已授权原生 CodeShell 工作会话 | Core 插件命令扫描与 Host 技能清单，按显式选择展开提示 | 会话权限快照、工作区写授权与待审批检查 | 可用配置连接的池键，按 Core reasoningControlFor 取枚举，agent/run 按输入排队 |
| Claude Code 独立房间 | 常驻进程没有提供可验证的命令目录 | 已绑定可写房间经 RoomModeAuthority，可触发重启和审批 | 进程启动参数取 room.modelKey，没有每条输入的强度目录 |
| Codex 独立房间 | 无可验证的斜杠目录 | 已绑定可写房间经同一授权方，下一进程生效 | 启动取房间模型，现有发送和目录无逐条强度契约 |
| 旧 Host | 普通文字 | 隐藏选择器 | 保留已声明的连接或房间模型选择 |

托管外部运行时与独立房间分别授权。没有原生会话选择证明的目标不借用原生清单。CLI 新建仍显式请求 default，避免受信 Claude 目录省略模式时直接开启全放行。

## 版本与复审范围

- 独占目录为 `.worktrees/drive-codex-2ky3lasw`，分支为 `codex/mobile/post014-composer-host-2ky3lasw`。先查分支、工作树、状态并执行 `git fetch origin main`。主线为 `e30110322546a847055ce9be9bcdabc0c1114126`，相对候选左右计数为 0 和 95。按仓规从该主线以 `--no-track` 新建分支，再用 `git merge --ff-only 4359cb78a8ee67022ef9dcd55cd0bb13aa702f4b`。版本标记仍为 `0.13.0-rc.1`。
- `git merge-base 0bf4954d6 4359cb78a` 得到 `0bf4954d65d5d70616eb24515c59a217492a00fd`。上批复审只取 `git diff 0bf4954d6...4359cb78a` 的 23 个文件。下文的跨包接线和额外防护是本批工作。2026-12-10 的原目录参考稿只读，未把其他产品的权限名称或能力当作本产品契约。
- 基线手机等 14 文件 94 项与原五文件混跑 158 项都通过。旧 Host 夹具验证输入区仍能切整条文本连接、切房间模型、提交附件、重查未知结果，未声明的批准入口和斜杠目录隐藏。普通新建继续使用电脑默认，已有 CLI 继续保留房间值。独立 CLI 新建显式 default，Codex 沿用只读，Claude 需批准。省略模式可能让受信任的 Claude 目录直接全放行，不能以恢复旧按钮为由省略。
- Mimi 复核覆盖推送 5 先到、页从 4 起补回 2 和 3，页游标与推送分离，迟到页、同文不同 ID、修订、连续隐藏页、空页、附件与工作链接。发现一处可复现遗漏，读取器对外观合法的聊天行没有保留原始 `hidden: true`。修复后和未知类型、代理、内部资料、审批一样按可见性过滤，气泡和文件入口共用结果。没有取原事故的真实记录。
- 复核配置缓存依赖电脑身份与已核对的会话目录，选项还须匹配该会话的可选连接。旧 Host 的配置迟到、新旧目录切换、不同设备与同 ID 重认证、模型不可用、CLI 只读及切换均有本地测试。上述样本未见其他真实入口误关或跨目标复用。

## 混跑与故障定位

上批记录中 158 项两次失败数为 1、2。本树清除的只有本树指向旧目录的依赖软链接，单独安装冻结依赖并正式构建。改代码前同序串行八轮、三进程并行三轮，均 158 通过、0 失败、0 跳过。没有自然复现旧失败，无法断言之前每个失败的唯一原因。没有发现必须依赖模块污染才会失败的证据。

`turn-queue-host.test.ts` 原先用固定 20 次让出等待首条派发。提交返回时可以只完成入队，真实派发仍在等待磁盘或房间工作。加 150 ms 慢派发样本后，旧夹具 43.39 ms 就检查了队列，期望 0、实际 1。连同 Mimi 隐藏行是 0 通过、2 失败。现在跟踪测试适配器实际返回的派发 Promise，等到当次及其启动的后续派发完成。没有改生产调度、放宽断言、增大 runner 超时、额外驱动 pump 或把五组拆开。150 ms 只在慢操作样本中产生负载。

| 阶段 | 轮数 | 每轮通过 | 失败 / 跳过 | 本树日志 |
| --- | ---: | ---: | ---: | --- |
| 修改前，正式构建 | 8 + 3 | 158 | 0 / 0 | `base1..8.log`、`stress1..3.log` |
| 等待修复后 | 9 | 159 | 0 / 0 | `green1.log`、`queue1..8.log` |
| 含全部功能与复审测试 | 8 + 3 | 167 | 0 / 0 | `final-mix-1..11.log` |

对照 `.github/workflows/ci.yml` 的 Desktop 独立进程规则，393 行运行 queue host 和两个 room-mode 文件，基线 81、等待修复后 82、最终 84 全过。其他文件分属 Desktop 主分片、Desktop Host 和 Server 组。五文件混跑另行保留，未修改 CI。

## 生产入口与失败处理

认证和配对由 `main/shell/mobile-gateway.ts` 显式开启 `RemoteHostManager` 的 `composer: 1`。Core 的 `protocol/mobile-remote-types.ts` 只声明可选能力、事件与输入值。Server 的 `mobile-client-event-validator.ts` 校验目标、字段、请求号和确认，真实 WebSocket 从连接附加 viewer 和 device。Web 的 `useRemoteApp → useComposerCatalog` 只在当前连接声明能力且目标可用时读取，按连接代次、会话选择、房间外部会话 ID 和请求号接受一次回执。无能力、断线、换目标、只观察或历史恢复未完成时不借用其他目录。

### U1　显式斜杠输入

1. 普通工作会话经 `MobileRemoteOrchestrator → handleClientEvent → answerComposer`，用 `captureSelectedAuthority + authorizeNative` 核对当前选择、原生运行时、项目和工作区。Host 的 `readSkillInventory(refresh)` 与 Core 的 `scanPluginCommands` 提供真实清单，过滤禁用、冲突、空内容和越界项。项目确有 loop-mode 技能才给出对应快捷入口。版本包含设备、查看连接、会话、选择代次、工作区及命令来源与内容的带密钥摘要，手机收不到正文、绝对路径或原始指纹。
2. `RemoteScreen.ChatView` 和 `PhoneConversation` 把当前目录交给 `PhoneComposer → CommandSuggestions`。点选只写草稿及命令身份，改变首词或换草稿时清除。手打同名文本仍是普通消息。
3. `message-draft → useRemoteApp.sendChat → mobileSessionReads.submitInput → parseMobileWorkSessionInput → submitPhoneSessionInput`。先按完整输入摘要查回执，首次才预留。经 `dispatchSessionInput → dispatchMobileChatTurn` 完成附件处理后，重新发现、验证、按技能或插件各自的占位规则展开到 `agent/run.task`，原文放在 `displayText`。失效、设备不符、参数越界或工作区变更拒绝并释放未交付的上传。重查已接收请求不重复执行。没有把独立控制操作或房间文本冒充成可执行目录。
4. 初始红测 54 通过、3 失败。联调首次夹具误用了非协议的无项目标识，122 通过、1 失败，改用 `session-v2:unassigned` 后通过。复审又复现技能正文里的 `$1` 和 `$$` 被误当插件参数。修复字面插入、目录占位、膨胀限制及读取期间撤销，真实本地 WebSocket 与占位测试 2 项通过。

### U2　批准方式

- `composer.read` 独立返回当前值、可选项、说明、风险和一次性版本。手机 `SessionChatControls` 对完全访问先二次确认，等待期间禁重提。只有同目标、同连接、同请求号且返回模式吻合的 `composer.result` 更新面板。拒绝或确认超时重新核对，旧 setter 和状态回显均不声明能力。
- 原生会话要有有效授权、空闲 worker、无排队或未决审批、可信工作区或无项目工作区、可核对且未限权的配置。由 Host 核对 `MobilePermissionModes`，提升到接受编辑或完全访问须电脑窗口确认，默认拒绝，120 秒失效。确认后再次核对权限、选择和活动状态才写入并通知桌面。启用此策略的生产 Host 对旧 setter 和发送字段不接受自行放权，新建仍允许由电脑决定默认权限。旧客户端若直接请求非默认新建模式须改用已授权的会话流程。
- 房间经 `isRoomPhoneEvent → NativeRooms.phone → rooms/phone → roomPhoneActions → RoomModeAuthority.inspect/openSession → RoomManager.applySessionOpen`。绑定房间、外部会话、类型、目录与修订，拒绝只读、忙碌、未决审批、待发队列和过期请求。保留 CLI 已有的记录、信任、审批卡、授权撤销与重启检查，交接进程时再核验设备。模型切换路径保持独立。
- 初次 105 通过、4 失败。二次 104 通过、2 失败，发现旧权限帧可绕过确认和同一成功回调可重复消费。修复后五文件 148 通过。两类房间均运行真实 RoomManager 和权限决策，CLI 进程启动替换为本地记录器。桌面确认通过注入决定覆盖拒绝、允许、授权变化与并发重复，未调起用户窗口。

### U3　按输入选择模型和推理强度

- `native-model.mobileTurnModels` 读取同工作区与会话配置，调用 `configuredTextModelSnapshot` 和 `reasoningControlFor`。只提供可用文本池键和真实 effort 枚举。原模型无法核对时不提供选择。只显示原连接确有且合法的显式强度，不推断目录默认值。连接整体切换仍有独立入口，忙碌时可选单轮值，不能切整条连接。
- 选中的 `turnModel` 包含 id、effort、revision，随草稿、图片重试、V2 输入摘要和持久回执身份流转。Web 先查原输入的回执，禁止把失效意图改成普通文本重发。V2 拒绝混用 nativeConnectionId 或 modelKey、额外字段、非法等级或畸形版本。Host 在附件处理前和物理派发前校验目标及配置指纹，随后明确传 `agent/run.model` 和 `agent/run.effort`。旧 `chat.send` 和 `room.send` 不接受这些覆盖字段。
- 真正排队的是 Core 的 `AgentServer.handleRunMulti → ChatSession.selectRunModel/enqueueTurn → Engine.switchModel(persist: false) → withReasoningEffort`。不经过独立房间和旧发送的 `MobileTurnQueueHost`。没有调用全局配置写入。测试从临时项目配置、生产解析和分发取得 worker 参数，再送入真实内存传输、AgentClient、AgentServer、ChatSessionManager 和队列，Engine 的切换使用真实方法，模型调用使用合成占位。
- 最初 146 通过、4 失败，忙时控件 2 通过、1 失败。另一次队列红测证实第三条普通输入继承第二条 low。现在同一 bridge、会话及目录保存原模型键，第一条普通手机后继用该键且不带强度。实测入队 high、low、普通，等待期间把配置改成 xhigh，运行时依次收到 thinking/high、thinking/low、normal/xhigh。缺失原连接和读取当前值各有独立红测。收到确定回执后释放单轮草稿，重复输入只读回执。
- **剩余边界**　队列快照绑定池键与显式等级，未冻结供应商连接所有字段。Core 在队首仍会按键解析配置，删除或失效可导致该轮拒绝。测试中的运行时使用可变合成模型池，未验证真实供应商端点更换。原键返回记录只存在当前 Host 的 bridge 内存中，桌面直接发起的下一轮、跨 worker 或进程重启不保证自动回到原键。V2 持久化保证的是输入身份和回执查询。没有改通用 Engine、全局模型设置或向其他生产者注入 configure。独立 Claude Code 与 Codex 的 `host/rooms/claude-session-agent.ts`、`codex-session-agent.ts`、`codex-room-launch.ts` 使用启动时的房间模型。现有输入没有逐条强度或可复验的命令目录，两个入口均隐藏，房间模型与排队仍可用。

## 验收与复现

Bun 1.4.5，Node 26.13.1。隔离 HOME 和缓存放在本树被忽略的 `artifacts/host/`，TMPDIR 来自仓外 mktemp。guarded runner 对每次分片再建独立 HOME。根目录执行 `bun install --frozen-lockfile`。手机是单独的 npm 锁，离线缓存缺 zxing-wasm，改用 `npm ci --prefer-offline --ignore-scripts --no-audit --no-fund`。未改锁、CI 或旧 checkout，未用临时 tsconfig 或路径映射。

```sh
# 以下在本隔离树用 zsh 执行。env 包含 HOME、仓外 TMPDIR、离线 Expo、测试浏览器和下列包路径。
source artifacts/host/env
bun run build
for p in apps/mobile packages/web packages/desktop
do
  bun run --cwd "$p" typecheck
done
bun run lint:test-shards
bun run lint:workflow-test-paths
bun run lint:engine-bypass
node_modules/.bin/eslint $(git diff 4359cb78a --name-only | grep '^packages/')
git diff 4359cb78a --check

d=packages/desktop/src/main/mobile-remote
h=packages/desktop/src/host/rooms
s=packages/server/src/mobile-remote
w=packages/web/src/hooks
guard() { node scripts/run-bun-test-shard.mjs --timeout 30000 "$@" }
mixed() {
  guard $d/{handle-client-event,session-v2-input}.test.ts $s/turn-queue.test.ts \
    packages/desktop/src/host/composition/mimi-chat.test.ts $d/turn-queue-host.test.ts
}
mixed
guard $d/turn-queue-host.test.ts $d/../cc-room/room-mode-{authority,host-boundary}.test.ts
guard apps/mobile/tests/{mimi-chat,mimi-conversation,phone-messages,settings-sections,room-queue,session-draft-replacement,host-configuration-cache}.test.ts \
  tests/mobile-{mimi-chat-parity,message-draft,model-groups}.test.ts \
  packages/desktop/src/main/pet/{mimi-turn-progress,mimi-chat-turn-rows}.test.ts \
  apps/mobile/tests/composer-{options,controls}.test.ts
guard $d/{handle-client-event,session-v2-input}.test.ts \
  $s/{mobile-client-event-validator,mobile-chat-turn}.test.ts \
  apps/mobile/tests/composer-{controls,options}.test.ts tests/mobile-message-draft.test.ts
guard $d/../mobile-remote-orchestrator.test.ts $d/{permission-modes,external-runtime-commands}.test.ts $h/phone.test.ts
guard $s/{remote-host-manager,mobile-client-event-validator,mobile-chat-turn,turn-queue}.test.ts
guard $w/useRemoteApp*test.tsx $w/useRuntimeModelCatalog.test.ts
guard packages/core/src/protocol/server.run-model.test.ts packages/core/src/llm/reasoning-effort.test.ts
```

| 最终验证，组间有交集 | 通过 | 失败 | 跳过 | artifacts/host 下的日志 |
| --- | ---: | ---: | ---: | --- |
| 原五组同进程 | 每轮 167 | 0 | 0 | final-mix-1 至 11 |
| CI 房间组合 | 84 | 0 | 0 | final-ciroom.log |
| 手机、Mimi 与桌面行投影 | 96 | 0 | 0 | final-phonebase.log |
| 输入与手机控件 | 153 | 0 | 0 | final-uchecks.log |
| Desktop 与 Host | 57 | 0 | 0 | final-hostcases.log |
| Server | 116 | 0 | 0 | final-servercases.log |
| Web hooks | 343 | 0 | 0 | final-webcases.log |
| Core 队列和强度 | 25 | 0 | 0 | core-run.log |

正式构建退出 0，Web 大块提示保留。三项类型检查分别退出 0。相关 packages 文件 ESLint 零诊断，分片检查覆盖 2964 个文件，最大进程 57 个文件，工作流的 239 个字面测试路径均存在，Engine 边界检查通过。以上为受影响组和指定 CI 对照，未运行全部平台 CI。

### 手机页面

```sh
source artifacts/host/env
(cd apps/mobile && bun run expo export --platform web --max-workers 2 --output-dir "$E/web")
# 只在 loopback 提供导出页面，在另一终端执行下面的脚本
python3 -m http.server 19247 --bind 127.0.0.1 --directory "$E/web"
# 测试终端同样 source artifacts/host/env
export DRAWER_SCREENSHOTS="$E/after"
mkdir -p "$E/after/compact"
for script in chat-settings cli-session mimi-notices display-refresh session-drawer phone-workflow navigation
do
  node "apps/mobile/scripts/$script-smoke.mjs" "$URL" "$E/after"
done
for script in chat-settings cli-session
do
  MOBILE_COMPOSER_TEST=1 node "apps/mobile/scripts/$script-smoke.mjs" "$URL" "$E/after"
  MOBILE_COMPOSER_TEST=1 MOBILE_COMPOSER_WIDTH=320 node "apps/mobile/scripts/$script-smoke.mjs" "$URL" "$E/after/compact"
done
```

旧声明路径 7/7、新声明 390 与 320 各 2/2，最终 11 次通过、0 失败。新声明使用原有本地 WebSocket 夹具。实际点击验证选择斜杠不发送、显式提交、取消高风险、等待和匹配回执、房间接管与排队、同键 high / low、图片上传首次 401 后保留重试、未知回执只查询一次。中途两次权限面板断言发现勾选没有公开为网页选中状态，已补 aria-checked。图片测试初版在单轮选择后又点了整条连接，改正动作顺序。320 首次使用旧脚本的固定横坐标 350，屏外点击无法关闭附件菜单，改用视口右侧留 40 像素，关闭与 Escape 断言均保留。

截图仅保存在本树 `artifacts/host/after/`，主要有 `390-{slash,mode-confirm,room-mode,effort,upload-retry,uncertain}.png`、`compact/320-{slash,mode-confirm,room-mode,effort,upload-retry,uncertain}.png`、`320-chat-menu.png`、`320-mimi-menu.png`、`mimi-notices.png`。未提交截图和临时依赖。没有使用真机、用户应用、实际 CLI 进程、真实会话、账户、密钥或付费模型。页面测试与真实 Host 协议、房间授权和 worker 边界分段验收，没有宣称在一台真实手机与真实桌面之间跑完。

## 提交与交接

| 提交 | 内容 |
| --- | --- |
| `8ff99ddf7` | 保留 Mimi 显式隐藏标志 |
| `33f456147` | 等待实际队列派发 |
| `073272a66` | U1 发现、显式提交和回执 |
| `5de5c61f8` | U2 会话与 CLI 房间授权和确认 |
| `3fb6bb2a3` | U3 输入身份、排队与普通手机后继 |
| `d15fd06cf` | 复审技能展开、授权上限、原强度及真实 WebSocket |
| `00e858785` | 两种宽度的页面回归 |

交接只新增本文件。保留原交接、分支、工作树与本地验证资料。后续若要求桌面等所有生产者在任意一轮结束后都无条件还原模型，需要通用运行时提供真正的单轮作用域与恢复机制。若要为独立房间开放另外两个入口，需要对应 CLI 提供可核验的命令发现和逐条模型输入契约。
