# 0.14 后手机原生界面核查

2026-12-15，旧 TODO 第 58 行和现行 **MO-1** 的界面交集。以只读的 `mobile-codex-app-ux-reference-20261210.md` 逐项核对，结合 [手机会话 PRD](mobile-conversation-capabilities-prd.md) 与 [Mimi 对话记录第 5 节](mimi-chat-log-20261211.md)。本批不关闭整个 MO-1。会话占用、回执恢复、持久目标等仍归各自批次。没有修改总清单。

- 隔离工作树 `drive-codex-2k8esfmm`，任务分支 `codex/mobile/post014-composer-2k8esfmm`。起始工作树干净。`git fetch origin main` 后从 `e30110322546a847055ce9be9bcdabc0c1114126` 新建分支，`git merge --ff-only 0bf4954d65d5d70616eb24515c59a217492a00fd`。比较结果为 0 / 94，无漂移。集成基线包号仍为 `0.13.0-rc.1`。
- 依据包括 `341a1f212` 的输入区、位置、审批抽屉与活动分工，`f210aba32` 的 Mimi 对话日志，`291297ee1` 的按作用域刷新，以及 `221638f3b` 的头像重读。保留现有设计，不恢复方案模式、云端执行位置、工具流水或桌面式全局设置。
- **第 1、2 项缺 Host 能力声明，第 3 项只支持切换已配置的连接。** 下面区分真实输入链路、组件契约测试和模拟 Host。后六项已在手机代码和隔离测试范围内核验。原设备历史事件及移动操作系统行为仍需外部验证。

## 逐项结论

| 旧 TODO / MO-1 | 核查与落地 | 证据 |
| --- | --- | --- |
| 1　斜杠候选 | 手机组件支持初始斜杠词的命令、名称、说明、来源和滚动选择。只接受与会话 ID 和类型相符的完整、唯一条目，点选只填草稿。当前协议没有可执行清单，正式界面继续普通输入，不展示示例或把启用的 Skill 当命令。 | `composer-options.ts`、`PhoneComposer.tsx`、`SessionChatControls.CommandSuggestions`，`composer-controls` 验证跨类型拒绝与点选。旧 Host 输入斜杠无候选。 |
| 2　批准方式 | 修复普通会话和 CLI 房间把当前值、旧 setter 或模型能力当成可切档授权的问题。无声明不显示切换入口。受控底部面板标出当前项、说明和风险，完全访问需要二次确认。目标变化、忙碌、待审批和撤销声明会阻止沿用确认。只向授权方请求，手机不乐观改档。 | `SessionChatControls`、`PhoneConversation`、`composer-controls`、`chat-settings` 和 `cli-session`。新建 CLI 见下文。 |
| 3　模型和强度 | 保留输入区选模型。对同一 V2 会话的可选文本连接，核对项目、唯一连接、服务、预设、名称及显式有效的 `reasoning` 或 `reasoning_effort` 枚举。可在同一模型不同强度的既有连接间切换，界面说明会使用连接的全部设置。缺值、不可用或有歧义时不猜强度。会话设置改用当前 V2 读取确认的路径，按当前会话刷新并与可选目录取交集。 | `RemoteScreen.ChatView`、`ChatSettings`、`SessionChatControls`、`configuredEffort`。模拟项目列表未到时旧设置请求缺少工作区头，修复后带正确路径，额外的不可用连接不可选。发送与排队见下文。 |
| 4　电脑、项目和执行位置 | 原有选择器展示电脑、路径和本机执行，可切换工作区。补上 CLI 确认页标题的“电脑 · 项目”，随单选变化。选择的项目消失时不代入上一会话目录。保留无项目和 CodeShell 新建默认权限继承。 | `RemoteScreen.chooseSessionKind`、`startCreation`、`cliCreateProblem`。抽屉脚本切换两个项目，核对创建目录、失败重试和两种 CLI。工作流验证无项目与项目 ID，导航脚本从新建页切到模拟中继电脑的口令页。 |
| 5　两个加号 | `341a1f212` 已完成共用锚定浮框。保留 `ComposerBar.PlusMenu` 的窗口坐标测量、滚动和关闭逻辑，未重做界面。 | `keyboard-layout`、`KeyboardAvoidingBox`、`phone-messages.test.ts`，普通会话和 Mimi 在 390 像素宽的视口及 320×640 缩至 320×352 的可视区验证弹层、末项可达、关闭及草稿保留。 |
| 6　Mimi 回复 | 修复推送超前导致翻页跳过中途回复、整页隐藏后无法继续翻页、非聊天行和内部附件混入聊天的问题。用户文本、附件、Mimi 的进度和最终文本按序保留。思考、工具、系统、日志、子代理、历史审批、分隔行和派工卡不进入气泡。 | `mimi-chat`、`useMimiChat`、`mimi-conversation`、`MimiWorkspace`，同名回归、桌面读写与跨端一致性测试。详见下文。 |
| 7　较早输出提示 | `341a1f212` 已取消纯历史缺口提示。`HistoryRecovery` 在没有实际失败时返回空，`RemoteScreen` 仍传恢复标识、历史缺口和失败状态。保留诊断与真实错误详情。 | `chat-settings-smoke.mjs` 注入 `gap: true`，检查两种旧文案均不存在，仍可打开真实错误详情。 |
| 8　Mimi 头像 | 保留工作进度、Focus、晨报与提醒。以显式关联的最新工作或收尾回复更新进度，不推断完成。Focus 无显式通知时只提供可编辑提问。当前已读、在线、会话一致的 Mimi 待审批可在最近活动主动展开，默认收起且不记住授权。CLI 房间审批仍在抽屉。 | `MimiNotices`、`mimiWork`、`mimi-notices-smoke.mjs` 覆盖展开、收起、工作预览、早报、无工具列表和草稿往返。 |
| 9　设置加载 | 已用 `SettingsLoading` 的指示器和三行骨架。冷读时位于各页内容顶部，热刷新保留原内容。手机本地语言页无需远程读取。 | `navigation`、`chat-settings`、`display-refresh` 实测 390×844 下电脑、项目、两处模型、默认权限、插件、Skill、MCP 和用量的指示器顶端均为 147 px。独立标题下的账号为 206，Mimi 和会话设置为 97，Skill 详情为 90。右侧会话设置按 94% 宽面板居中。 |

## 发送、排队与跨包接线

1. **命令清单和执行仍缺协议。** `packages/core/src/protocol/mobile-remote-types.ts` 的认证能力和事件没有按工作会话、Claude Code、Codex 返回的命令表。`packages/server/src/hub/configuration.ts` 的技能配置不保证可调用，桌面插件命令发现也没有直接授权给手机。需由 Host 从运行时取真实目录，绑定当前设备、会话或房间、版本与可用状态，在提交时再次验证命令及参数。补齐 Core DTO、Server 的 `mobile-client-event-validator.ts`、桌面 `main/mobile-remote/handle-client-event.ts` 和对应运行时分发，再由 `packages/web/src/hooks/{remoteAppTypes,useRemoteApp}.ts` 提供已核实的目录，切换目标或断线清空。在 `RemoteScreen.ChatView` 和 `PhoneConversation` 向 `PhoneComposer.commands` 传入同目标目录。若采用结构化调用，还需在草稿与提交中携带指令身份。验收需覆盖三种目标、撤销、重连、旧 Host、错误目标和一次执行。当前仅组件可接受数据，线上没有提供者。
2. **批准档位和确认回执仍缺协议。** `permission.mode` 是单个状态，Web 的 `setPermissionMode` 会先改本地状态，桌面 `handle-client-event.ts` 的 `permission.setMode` 分支保存模式。三者均不能证明某档获准。Core、Server 和 Web 上述路径需增加目标相关的可选档位、风险、当前值、版本及成功或拒绝回执。桌面普通会话须在写入前校验，CLI 继续经 `main/cc-room/room-mode-authority.ts`。授权方再绑定两处 `SessionChatControls.approval`，只从 Host 回执更新。测权限缩减、拒绝、跨目标、断线、只读、忙碌和重复确认。当前未向旧 setter 接线。
   - 新建独立 CLI 时，`resolveCreateMode` 在省略模式且 Claude 目录受信任时可选中 `bypassPermissions`。手机现在明确请求受限的 `default`，显示 Codex 只读或 Claude 逐次确认。取消未声明的创建时放权按钮。已存在的房间、普通会话继承、电脑设置中的默认权限和待审操作不被此改动重置。
3. **连接切换可用，单轮强度仍待跨包。** `runtime.models.ok.nativeCatalog` 经 `main/mobile-remote/native-model.ts` 只提供会话可用的 ID 和名称。手机将其与同项目的配置快照及 `hub/model-parameter-metadata.ts` 公开枚举相交。工作会话的文字发送使用高强度连接 ID，图片重试使用低强度连接 ID，未知回执沿用原输入身份。没有写全局设置。推理强度只表示连接上的明确配置，切换连接可能同时改变其他选项。模型默认值、未核实目录和独立 CLI 不推断强度。
   - `useRemoteApp.ts` 的 V2 `submitInput` 走 `parseMobileWorkSessionInput`。实测接受 `nativeConnectionId`，拒绝混用 `modelKey`、额外 `effort`、`reasoning_effort` 或 `queue`。运行中原生模型意图不会进入可变模型队列。Codex 房间用 `ccRoom.openSession` 更新模型，`room.send` 在 `turnQueue: 1` 下传 `queue: true`。已验证即时接收、`chat.queued` 与 `queue.state`、待处理时禁切、原房间绑定和无额外覆盖字段。`159e3dfa9` 绑定的是 Core 的 `agent/run`，不能据此推定手机支持单轮强度。
   - 接线需在模型目录提供每种运行时的合法强度和实际选中值。扩展 Core 移动事件和 V2 输入身份、`packages/server/src/mobile-remote/session-input-fields.ts`、Web `sendChat`、手机 `message-draft.ts`、桌面 `session-v2-input.ts`、`dispatch-session-input.ts`、`turn-queue-host.ts` 及对应运行时。验收覆盖两条不同强度排队、途中改配置、重复提交、回执重查和断线恢复，确保按各自提交快照执行。

## Mimi 漏读定位

- `packages/desktop/src/host/composition/mimi-gateway-turn.ts` 的 `runMobileAppTurn` 传入 `progress: true`。同目录 `mimi-chat.ts` 读进度，`main/pet/mimi-turn-progress.ts` 从记录中提取可见片段，`mimi-chat-turn-rows.ts` 生成进度、派工与回复。IM 和部分内部轮次不生成同样的进度行。遵守日志方案，手机显示该轮落定的 `progress` 和最终 `text`，不拼实时思考流。
- 复现一例只读过序号 1、重连时先推送 5、最新页从 4 起的情况。旧逻辑以 5 判断连续性，序号 2 和 3 无法补读。现以已读取页面的最高序号判断缺口，保留推送并从 4 往前补。旧游标或另一会话的迟到回应不改变当前分页。按 ID、修订号去重，按序号排列，内容相同但 ID 不同的发言均保留。
- 连续两页仅含隐藏行时，列表高度不变，自动翻页可能停止。保留自动翻页并提供继续加载按钮。空页声称还有历史却不给游标时按读取异常处理，确认读到底后撤掉按钮。气泡和附件面板使用同一可见性规则。工作链接附在 Mimi 正文时保留正文，提醒和工具细节不混入聊天。
- 无原事故轮次的授权记录，不能判定旧反馈那句话具体丢在哪一段。若桌面没有写出对应行，需要在合成轮次或获授权的去标识样本上比对转录、Host 落盘、`GET /api/v1/mobile-workbench/mimi/chat`、`mimi/chat.changed` 与手机渲染，按 seq / id / rev 定位。不得用工具输出补造发言。

## 验证与复现

使用 Bun 1.4.5、Node 26.13.1。依赖来自已有缓存，手机依赖在本树内独立复用相同锁文件版本。共享依赖链接指向旧构建，标准 Core 构建首轮缺 Link 导出，桌面测试首次加载也缺本版 Core 的 `session-v2`。在忽略目录内建立仅供验证的路径映射，未改仓库配置或其他 checkout。Core 的临时项目继承原 tsconfig，仅把 Link 指到本树声明。桌面分片的临时 tsconfig 按本树 package exports 映射 Core、Link 的 dist 和 Server、Host、Coding 的对应源码入口，不替换待测函数。

```sh
export E="$PWD/artifacts/post-014-mobile-ui"
export HOME="$E/home" TMPDIR="$E/tmp" CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1
bun run --cwd packages/link build
bun run --cwd packages/core clean
bun run tsc -p "$E/build-core.json"
bun run --cwd packages/core copy-assets
bun run --cwd apps/mobile typecheck
xargs ./node_modules/.bin/eslint --max-warnings 0 < "$E/owned-files"
xargs ./node_modules/.bin/prettier --check < "$E/owned-files"

node scripts/run-bun-test-shard.mjs --timeout 30000 \
  apps/mobile/tests/{mimi-chat,mimi-conversation,phone-messages,settings-sections,room-queue,session-draft-replacement,host-configuration-cache}.test.ts \
  tests/mobile-{mimi-chat-parity,message-draft,model-groups}.test.ts \
  packages/desktop/src/main/pet/{mimi-turn-progress,mimi-chat-turn-rows}.test.ts \
  apps/mobile/tests/composer-{options,controls}.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 --tsconfig-override="$E/tsconfig.shard.json" \
  packages/desktop/src/main/mobile-remote/{handle-client-event,session-v2-input}.test.ts \
  packages/server/src/mobile-remote/turn-queue.test.ts packages/desktop/src/host/composition/mimi-chat.test.ts
node scripts/run-bun-test-shard.mjs --timeout 30000 --tsconfig-override="$E/tsconfig.shard.json" \
  packages/desktop/src/main/mobile-remote/turn-queue-host.test.ts
```

- 所有单测经仓库 guarded runner 再隔离 HOME、CodeShell 和 XDG 数据目录。基线 83 通过、0 失败。Mimi 目标回归最初 12 通过、6 失败，修复后含一致性 23 通过。空游标回归先 8 通过、1 失败。强度元数据歧义和有新审批时的二次确认回归先 5 通过、2 失败，后 7 通过。新组件首次红灯含尚未实现的模块，行为证据以具体断言和前后包交互为准。
- 最终三组依次 **94、116、42 通过，共 252 通过、0 失败、0 跳过**。类型检查通过，22 个手机源文件、脚本和测试通过 ESLint 零警告与 Prettier。未运行全仓。
- **混跑未稳定。** 上述后两组合跑 158 项时，两轮分别为 157 通过、1 失败与 156 通过、2 失败。均在未改的 `turn-queue-host.test.ts`，第 1357 行等待上传保留期间队列预期 0 实为 1，第 890、1050 行模拟 Claude 房间尚无首个 agent。该夹具的 `deliver` 用固定 20 次事件循环等待，时序原因尚未证实。原断言、原超时拆分后全部通过。建议会话可靠性组在该夹具按实际入队或派发信号排查，保留混跑回归。原始结果在 `final-host.log`、`final-host-isolated.log`、`host-rest.log`、`queue-only.log`。

### 界面验证与留证

```sh
(cd apps/mobile && bun run expo export --platform web --max-workers 2 --output-dir "$E/web-after")
python3 -m http.server 19272 --bind 127.0.0.1 --directory "$E/web-after"
# 在同一隔离环境的另一个终端中，CODESHELL_TEST_CHROMIUM 指向本机浏览器
export DRAWER_SCREENSHOTS="$E/after"
for name in mimi-notices chat-settings cli-session session-drawer phone-workflow navigation display-refresh
do
  node "apps/mobile/scripts/$name-smoke.mjs" http://127.0.0.1:19272 "$E/after" || exit 1
done
git diff --check
git diff --cached --check
```

- 变更前 Expo 包使用 19271。增强断言分别复现普通会话、Codex 房间和新建页存在未声明的权限按钮，以及 Mimi 聊天出现派工卡。开发中又复现连续隐藏页停住、设置请求缺工作区和 CLI 标题缺项目。最终生产模式 Web 导出 **7 个脚本通过、0 失败**。其中刷新脚本覆盖 320、390 两种宽度的冷启动、重试和重新认证。
- 本树未提交证据根目录为 `artifacts/post-014-mobile-ui/`。对照 `before/390-undeclared-bypass.png` 与 `after/390-composer.png`、前后两版 `mimi-chat.png`。CLI 标题修正前的中间版本另存为 `before/phone-codex-location-without-project-heading.png`，对应 `after/phone-codex-location.png`。其他重点为 `after/320-{chat,mimi}-menu.png`、`after/mimi-{notices,files}.png`、`after/loading-*.png`、`after/390-loading-models.png`。
- 使用本机浏览器和真实 Expo 视图，HTTP、WebSocket、账户、设备和消息为隔离夹具。没有访问真实用户资料、外部账号写入或安装应用。尚需在 iOS、Android 真机上核验软键盘、手势返回、安全区、横竖屏和无障碍，并在获授权的新旧 Host 上验证真实授权、配置、排队及 Mimi 跨端结果。
- 自审覆盖目标错配、审批失效、旧 Host、配置歧义、未确认输入、分页重放及提交清单。`git diff --check` 与暂存区检查均退出 0，无输出。逐项核对 23 个文件，只含本次手机改动和本文，截图、依赖、临时映射及日志不提交。
