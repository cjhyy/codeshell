# 聊天里的三项 P0 问题

2026-12-31 对照 `main`（`ef1e66699`）核查。本文补充[聊天需求与验收 C45–C52](chat-content-design.md)和[会话归属核查 H02、H05、H07](session-host-gap-audit.md)。下面分开记录已复现的行为、仍缺的证据和期望结果。示例均用代号，不含用户消息、图片和本机路径。

## 1. 停止或完成后，能在原会话切换模型

**复现。** 进入已登记、保存模型 A 的工作会话。分别让上一轮正常结束、手动停止并等 Host 确认已停止。待会话空闲、没有待发项后，选择同一运行时下可用的 B，再发送一条新消息。配对 Web 和手机都要测，分别记录打开列表、选中、确认、发送、收到拒绝的时点。

**已有证据。** 同一工作会话有 7 条「会话模型已在别处更改，请刷新会话后重新发送」的拒绝回执。按记录位置分为两组，都落在正常完成与下次成功输入之间。记录未保留每次选择的模型、强度和设置版本，无法按回执确定设备类型，也无法把拒绝归因于停止。

**可单独复现的冲突。** 固定同一份已登记设置 A，不进行并发修改。组合真实准入函数和配对派发函数，输入 B 在触达运行时前就收到上述拒绝，输入 A 能进入运行时准备阶段。这证明主动选新值也可能触发冲突文案。此用例未连接真实引擎。

| 环节 | 当前行为 |
| --- | --- |
| 选择 | [配对 Web](../../packages/web/app/DesktopApp.tsx) 的 `chooseRuntimeModel` 将选择记入本地。手机在[界面](../../apps/mobile/src/RemoteScreen.tsx)设置草稿模型，由[消息草稿](../../apps/mobile/src/message-draft.ts)构造下轮请求 |
| 提交 | [共用发送入口](../../packages/web/src/hooks/mobileInput.ts)随输入携带 `modelKey`、`nativeConnectionId` 或 `turnModel`。其中包含用户的新选择，也可能包含上次读取的旧值 |
| 裁决 | [admitRunSettings](../../packages/host/src/services/session-run-settings.ts)对已登记会话按目录设置求生效值。[dispatchSessionInput](../../packages/desktop/src/main/mobile-remote/dispatch-session-input.ts)发现请求的模型或强度与准入结果不一致时可返回同一错误。清空队列或重连无法替代一次有效的模型选择 |

**改动要求**

1. 明确区分「沿用会话」「仅下一条使用 B」「将会话默认改为 B」。选择器要说明生效范围。显示已选不代表已经生效。切换本身不重发上一条，不自动续跑，不改写已完成轮次。
2. 同一 Host 校验会话代次、设置版本、授权、模型可用性和推理强度。会话默认走已有 `updateSettings` 并等回执。单次选择由 Host 在接收原输入时一并校验、绑定。没有明确选择时沿用 Host 生效值。不要从普通消息里无条件覆盖目录。
3. 停止尚未确认时显示「正在停止」，新选择可留在草稿。确认空闲后，无需退出重进即可选 B。若还有排队项，说明对哪条生效。已受理项沿用确认时的模型，迟到的停止回执不能覆盖新选择。
4. 只有确认存在版本冲突才提示其他端修改，并展示当前值与待选值。强度不兼容、连接失效、无权限和需要另开会话分别说明。保留草稿及附件，明确拒绝后由用户确认再发，结果未知时只查原回执。跨运行时无法原地切换时先说明影响，再由用户选择，禁止无提示新建或偷偷回退到 A。
5. 诊断记录保存失败阶段、选择范围、设置版本、冲突字段和可关联的请求标识。避免记录正文、连接密钥、完整文件路径。Web Hub 和桌面云端另测，不能将配对通道的复现结果外推到所有 Web 入口。

## 2. 正文按原顺序常驻，只收起相邻的执行过程

[打开分段样稿](chat-content-demo.html#process)　[打开多端样稿](chat-mobile-demo.html)

**复现。** 在同一轮依次输入公开正文 A、命令 X、正文 B、命令 Y、正文 C。将同一批条目交给真实的 `visibleItems`、`remoteSessionFeed` 和 `hubSessionRows`。省略用户问题后，得到下表。箭头表示显示顺序，括号表示可展开的独立过程组。

| 时点 | 配对 Web 当前默认可见 | 目标 |
| --- | --- | --- |
| 首段开始输出 | A | A |
| 第二段开始输出 | B | A →（X）→ B |
| 最终段已完成 | C | A →（X）→ B →（Y）→ C |
| 两组均展开 | 完整数据中有 A、X、B、Y、C，当前页面缺少整轮展开入口 | A → X 明细 → B → Y 明细 → C |

**从 Host 追到页面**

- [Host 历史摘要](../../packages/host/src/services/session-history-pages.ts)的 `summaryItems` 只取首条提问、最终或最近回复等候选，另有[实时输出过滤](../../packages/host/src/services/session-live-output.ts)。只改气泡样式无法补回历史中没有下发的段落。
- [移动连接](../../packages/web/src/session/mobileSession.ts)使用 `mobile` 配置。[Session Client](../../packages/session-client/src/session.ts)请求摘要，[可见条目](../../packages/session-client/src/history.ts)按每轮一个回复标识筛选。手机[工作会话](../../apps/mobile/src/WorkSessionTranscript.tsx)可以展开整轮。[配对 Web](../../packages/web/app/remote-session-feed.ts)把筛后的条目传给[会话视图](../../packages/web/app/HubSessionTranscript.tsx)，已知条目的详情读取无法列出缺失条目。
- [Web Hub](../../packages/web/app/hub-session/link.ts)有独立的 `hub` 配置。另一些使用 [processActivityProjection](../../packages/web/app/processActivityProjection.ts) 的聊天路径会把最后一个工具之前的解说一起归入过程组。两条路径需分别回归，不能只修旧分组函数。

**Codex 参考。** [官方 App Server 的消息条目](https://learn.chatgpt.com/docs/app-server#items)为每条助手消息提供独立标识，阶段可区分进度、阶段性回答和最终回答。阶段性回答后仍可调用工具。[公开终端流式处理](https://github.com/openai/codex/blob/main/codex-rs/tui/src/chatwidget/streaming.rs)按轮次和消息标识处理完成事件，[活动显示](https://github.com/openai/codex/blob/main/codex-rs/tui/src/chatwidget/activity_presentation.rs)单独接受展开状态。下列为 CodeShell 的产品规则，未核实 Codex 桌面应用的具体布局。

**改动要求**

1. Host 给出按序排列的主会话正文、可见交付物、待办和轻量过程索引，包含稳定条目标识和可请求的详情范围。正文过长可分页，必须留原位入口。工具输出按需加载，手机无需先下载整轮日志。旧 Host 只有整轮读取时，在有遗漏的轮次提供「查看本轮完整记录」，读取失败保留已有正文和重试入口。
2. 同一会话代次、轮次、条目的增量才更新对应正文。完成快照只校正该条。新的公开消息另起一段，缺少阶段标签也不能覆盖前文。重连、回放、历史补页和重启后按同一身份与次序合并，禁止按文本相同去重。
3. 公开的思考摘要、工具、命令可折叠。普通进展正文、图片、用户插话、审批和接管打断分组。隐藏推理既不传给界面，也不补写。组内失败、等待和中断在收起时仍可发现。只有公开摘要没有工具时不虚报步数。这项折叠不更改模型上下文。
4. 每组独立展开，历史位置和早先展开的组不随流式刷新重置。停止在 B 时保留 A、X 和已收到的 B。复制本轮正文按 A、B、C 的顺序，排除步骤标题、命令、状态和回执。电脑可行内展开，手机可用底部面板。

## 3. 工作会话和 Mimi 都能查看获准交付的图片

**已核实。** 工作会话和 Mimi 的回复曾引用同一个实际存在的本机 PNG。两条引用只有 Markdown，文件所在目录受限。另有 Mimi 图片消息虽带附件字段，仍指向原始本机文件。微信有独立的发送成功记录，不能证明手机会话可读或收件人已读。

**读取边界。** [工作消息](../../apps/mobile/src/WorkItemView.tsx)的结构化附件入口目前用于用户消息。助手图片走 [MarkdownBody](../../apps/mobile/src/MarkdownBody.tsx) 和 [ChatImage](../../apps/mobile/src/ChatImage.tsx)，项目外绝对路径以及点开头的目录不能按项目图片加载。[Mimi 视图](../../apps/mobile/src/MimiWorkspace.tsx)还要满足当前会话可用的读取范围，[旧附件校验](../../apps/mobile/src/chat-image-source.ts)只认该会话自己的附件目录。把同一个绝对路径从 Markdown 挪到附件字段也不能解决。

**改动要求**

1. 生成、发布为会话交付物、当前设备可读、微信发送分别记录。只对明确交付且获准的文件，由 Host 在临时文件失效前登记稳定的图片引用，绑定会话代次、消息和附件。复用[工作附件读取](../../apps/mobile/src/WorkSessionAttachment.tsx)的授权思路，不能开放任意路径、隐藏目录或把磁盘路径当下载链接。
2. 工作会话与 Mimi 分别检查可见范围。转述要为目标消息取得相应读取授权，不因能读原会话或微信发送成功自动扩大权限。仅文本提及的本机文件不自动发布，也不自动转发给外部渠道。
3. 在交付消息原位展示缩略图，点开看大图并按权限保存。图文交错和多图按原序，过程收起后仍可见。上传中的图片、用户发来的附件和助手交付物都要测。手机回后台、重连或重开历史仍按原引用读取，不重新生成图片。
4. 分别提示「正在准备图片」「图片已过期」「无查看权限」「加载失败，重试」。老记录无法安全解析时给出重新附加入口。撤权后关闭预览、清除不再可见的缓存并拒绝旧请求。即使微信未绑定，也能查看会话已授权的图片。
