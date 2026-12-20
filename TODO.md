# CodeShell 待办

2026-12-16 梳理，对照 `main` `424cae39e`（0.14.0-rc.1）。分三块：**马上修的 bug**、**Roadmap**、**发版与真机验收**。第一节每一条都在当天对着当前代码重新核实过；标"已复现"的实际运行过，其余是读代码确认，标"待运行确认"的还需要跑一次。

2026-12-15 核对。0.14.0-rc.1 候选已整合 #825 的运行中答题和 #827 的手机队列。下文区分代码、决策、发行验收和暂缓项。旧编号与原始证据见[清理对照](docs/todo/post-014-todo-triage.md)、[分批台账](docs/todo/post-014-batch-audit.md)、[第二次组合](docs/todo/post-014-combined-02.md)和[组合 03](docs/todo/post-014-combined-03.md)。历史统计中的“未核”表示当时尚未核查。PF-11 已完成 [Linux 八轮对照](docs/todo/post-014-b13-ci.md)，保留当前隔离。

## 一、马上修的 bug

### 影响正常使用

- **B-36**　OpenAI 直连选 GPT‑5.6 / GPT‑6.x 一带工具就报 400（2026-12-18 实测）。这些模型在 `/v1/chat/completions` 上默认开思考，带工具时必须显式传 `reasoning_effort: "none"`，不传也报同样的错；6.3 Astra、6.2 Astra/Sol、6.1 Sol、6 Astra 不接受 `none`，只能走 `/v1/responses`。所以 `llm/providers/openai.ts` 的去掉参数后自动重试无效，`capabilities/rules.ts` 的 `noEffortWithTools` 也一样无效：它只是不发这个参数（且正则只匹配到 5.x）。内置 `openai` 模板全走 chat 接口，没有 Responses 模板。本机临时做法：用户目录建 `openai-responses` 模板（`protocol: "openai-responses"`），12 个连接改指过去，实测带工具往返全通。修法：内置加 Responses 模板，或者按模型自动改走 Responses；同时把这条 400 认定为不可自动纠正。验收：真实 Key 用 5.6 和 6.x 各跑一轮工具往返。
- **B-01**　快聊已完成却只显示用户消息（待运行确认）。`qchat-` 和临时会话在 `core/src/session/output-coverage-state.ts` 被当成不存在，`SessionSnapshotStore` 随即报 unavailable，`worker-output.ts` 把创建气泡、最终回复和结束事件整帧丢掉；增量能过，所以只剩用户消息。没有覆盖 `qchat-` 流的测试。
- **B-02**　后台唤醒后审批卡能看到、提交却报 `-32010`（待运行确认）。`agent/approve` 只认会话的属主窗口，而后台唤醒的那一轮不认领属主；审批请求又广播给所有窗口，所以谁都能看到卡、谁都交不了。验收：冷启动恢复、切换窗口和重试，只有获授权窗口能提交，同一请求只执行一次。
- **B-03**　撤权错误没有任何日志。`desktop-host/server.ts` 的 `detach()`、`revoke()` 和异常分支都静默返回 `-32010`，不记方法名也不记原因；这个错误码还有四处别的来源。先补这条，B-02 和 Q-01 才查得动。
- **B-04**　Codex 长会话无法续跑。`thread/resume` 只带线程和配置，默认回传全部历史（184 轮约 25 MiB），超过 app-server 客户端 16 MiB 的单行上限，报 `-32003`。加 `excludeTurns: true` 后约 77 KiB；仓库里目前没有这个参数。验收：长历史线程能恢复并开始下一轮，不另建线程。
- **B-37**　桌面新建会话后第一次发送，先闪一下空的新聊天页（欢迎页或加载圈），过一会儿才出现消息；用 Codex / Claude Code 外部运行时的时候这段空白能有好几秒（12-18 查明，回归自 12-14 的 `0f076e42e`）。根因：`renderer/app/useRunController.ts` 的 `sendTurn` 先用 `ensureActiveSession()` 同步切到新会话（这时它是空的），用户消息（`projectInput()`）却要等 `flushSessionPersistence()` 写完会话目录、运行时启动之后，在 `publishInput()` 里才显示；外部运行时要等 `start()` 完到 `send` 才显示。12-18 用户定：像微信和 Codex 那样，先显示消息，发失败了消息留在原处标"未发送"并可重发，不再把文字退回输入框。Codex（ChatGPT.app 26.1215）的顺序是：先把用户消息写进新对话的本地数据，再调 `onOptimisticTurnStarted` 跳过去，最后 `startCompletionStream`。修法：① `projectInput()` 提到落盘和启动之前，和切换会话放在同一次渲染里；② 用户消息加"未发送"状态，旁边显示红色感叹号和"重新发送"，重发沿用原来的 `clientMessageId`，不出现重复消息；③ 会话目录没写成功、发送前模型选择失效（`routeRevoked`）、启动失败（`startupFailed`）、还没真正发出去就点了停止（`pendingLaunch.cancelled`，现在这种情况消息直接丢了），这几种都改成消息标未发送，不再退回输入框或排队区，免得一条消息出现两份；回答 Goal 提问时没发出去，照样恢复 Goal 提问，消息另外标未发送；已经发出去、之后运行报错或结果未知，以及恢复状态下暂存的消息，都保持现在的处理不变。限制："未发送"只存在本机界面快照里，主进程会话记录里没有，所以在未发送状态下重启应用，这条可能就不见了，要等 session-v2 改造才能留住。验收：首次发送时还没落盘，消息就已经显示、不出现欢迎页；上面几种没发出去的情况都留下未发送消息，输入框和排队区里不重复；重发后不出现重复消息；跑 desktop 分片测试和类型检查。
- **B-39**　原生直连模型（OpenAI、OpenRouter 等，非 Codex / Claude Code）的会话，一轮结束后模型标签常变成"选择模型"，提示"正在读取此会话的模型"或"无法确定此会话的模型，请重新选择"，过一会儿又恢复（12-18 会话 `s-mxsn34iq-c94feb89` 反馈，用的是 `openai-gpt-6.3-astra`）。根因：会话的 `state.json` 里没有 `modelConnectionId`，只有 `model`/`provider`；而桌面从 12-14 的 `0f076e42e` 起只认 `modelConnectionId`（`desktop/src/shared/external-runtime-models.ts` 的 `persistedWorkbenchModelKey`，缺了就返回 null），`renderer/app/useSessionModelReconcile.ts` 读盘后把 override 改成 `SESSION_MODEL_RESELECT`。字段丢失在 core：桌面切模型走 `agent/configure` → `engine.switchModel()`，里面 `configuredModels.clear()` 把连接 ID 清掉；每轮开跑写盘用 `modelConnectionId: this.configuredModels.id`（`engine.ts` 约 1753 行），经 `session-manager.ts` 的 `...actualModel` 覆盖，于是每轮都把它写成 undefined。桌面发送不带 `configuredModel`（只有手机、宠物带），所以桌面原生会话从来存不下这个字段；12-18 抽查最近 40 个会话全都没有。Codex / Claude Code 走另一套判断，不受影响，所以之前没暴露。session-v2 分支（到 `step6-desktop` 2282e1070）这三处都没改。没查清的：为什么恰好在一轮结束时触发重新读盘、为什么过一会儿又自己好了。修法（倾向 A）：A. core 里 `switchModel` 切到连接时把该 key 记为会话绑定的连接，写盘时 `modelConnectionId` 为空不覆盖旧值；B. 只改桌面，`agent/run` 带上 `configuredModel`（core 冲掉字段的问题还在）。已丢字段的旧会话：下次手动选模型发送后补上，或读盘时按 provider + model 唯一匹配回填。另：同会话 07:21、07:45 从 Claude Code 切回原生时 `agent/configure` 报 `-32010 Desktop Host authority was revoked`（外部运行时正好在退出），是另一个小问题。验收：原生模型会话连跑多轮、切走再切回、重启应用后，模型标签都不掉成"选择模型"，`state.json` 里保留 `modelConnectionId`。

### 会删文件或丢数据

- **B-05**　工作树创建失败时误删已有的同名工作树（已复现）。`coding/src/git/worktree/crud.ts` 的回滚无条件执行 `git worktree remove --force`。同一会话换分支前缀再建同名工作树，第二次失败后原目录和未提交文件被删，只剩分支。现有测试只覆盖未登记的残留目录。
- **B-06**　工作树自动退出会删掉没保存的东西，三处：状态检查不带 `--untracked-files`，设了 `status.showUntrackedFiles=no` 时新文件看不见；状态检查失败被当成"干净"；`detach` 走的是带 `--force` 的删除。
- **B-07**　桌面定时任务错过一次后卡死。`host/automation/storage-owner.ts` 处理 `job_missed` 时把执行中的记录也删了，之后的 `job_end` 找不到它，回执停在 `running`，下一次执行报"已有执行声明"起不来。
- **B-08**　网关消息的附件下载失败时整条消息丢失。`chat/src/delivery-queue.ts` 吞掉加载失败，这条消息变成不持久化，却照样回复已入队；重启后连正文都没了。
- **B-09**　云账号续期时一次写盘失败就登出并撤掉手机中继，没有重试，恢复写入后 `resume()` 也回不来（有一条测试断言了现在的行为，改的时候要一起改）。同一件事的另外两面：电脑重新登记后远程访问写死为关闭，电脑和手机都不提示要重新授权；账号的加载、写入、登出全程没有日志，掉登录后无从查原因。
- **B-10**　磁盘写满后外部会话既不能续发也不能转发。恢复预检沿用普通命令的校验，遇到 `outputRecoveryIncomplete` 一律拒绝，再被显示成"请检查连接后重试"；没有针对写满的处理，也没有"从已核验的历史新建会话"的出路。完整场景（写满、释放空间、重启、转发）待运行确认。
- **B-11**　桌面重启后 Goal 一直等着已经中断的派单。退出、关窗和主动停止走同一条 `stop()`，清空回执队列、中止作业并删掉历史，但落盘的 `waiting / finite_background_work` 状态还在，冷启动时没有对账。
- **B-41**　删除普通会话后，Host 库里仍留着它含正文的历史行（2026-12-20 第 6 步核对时发现）。桌面 `sessions:delete` 走 `desktop/src/main/shell/session-lifecycle.ts` 的 `deleteDesktopSession`，只删会话目录、附件和浏览器分区，不清 Host 库：目录行（`registered_sessions`、来源、`session_settings`、回执）和历史行（`items`、`turns`、`projection_state`）都留着。会话已读不到，但历史行要等下次有人读这个会话才被懒清理，删了的会话正文因此长期留在磁盘上。快聊关闭时已改为调用清除命令（第 6 步 D3），普通会话没有接。修法：`sessions:delete` 和归档清理也调用同一个清除命令。验收：删除普通会话后，Host 库里按会话号查不到任何行。

### Mimi

- **B-12**　微信回复误报"这个会话不在了"。`external-runtime-control.ts` 判断会话是否存在只看是否在线，桌面重启后运行时还没恢复就被当成已删除，发送前直接返回。要区分未连接、已删除和状态未知。
- **B-13**　蓝点把外部会话每完成一轮都算一条新未读。未读键是"会话 + 完成时间"，不区分外部会话；只有带焦点打开那个会话或 Mimi 页面，或点卡片的关闭，才会标已读。
- **B-14**　外部模型确定失败后，旧的同 ID"重新发送"按钮在两种情况下还会出现：聊天记录写入失败时，以及记录更新到达之前。根因是"已确认失败"仍被统一标成可重试，没有显式传到界面。正常路径已修。

### 手机

- **B-15**　打开未登记的会话时，旧读口可能直接显示「发一条消息开始」。已登记的会话读取失败后缺少重试入口。新建 Claude Code、Codex 和无项目会话的登记已随 [#852](https://github.com/cjhyy/codeshell/pull/852) 合入集成分支。重写第 7 步切换手机读口时验收加载、空会话和失败重试。
- **B-16**　重开会话后模型按钮退回「会话模型」。[#856](https://github.com/cjhyy/codeshell/pull/856) 已让目录返回模型选择和生效值。重写第 7 步切换手机读口时验收模型回显。

### 小项（各自独立，S）

- **B-30**　桌面端从 Goal 打开的后台任务弹窗会挡住进度面板（12-17 截图反馈）。点击「查看 Codex 进度」打开右侧面板后，应自动关闭原弹窗并移除遮罩，无需再点右上角的 ×。
- **B-31**　聊天里点裸文件名会打开会话根目录下的同名文件，或者直接打开根目录（12-17 会话 `s-mxr66oi8-f6dba592` 反馈）。模型把 `.agent-runs/third-party-apps/README.md` 简写成 `README.md`、`accounts.md`。`renderer/markdown/remarkPathLinks.ts` 的 `BARE_FILENAME` 把它们识别成链接，`main/shell/open-local.ts` 的 `openPath` 再按会话 cwd（仓库根）解析：`README.md` 打开的是仓库根目录的 README，`accounts.md` 在根目录下不存在，就在 Finder 里打开根目录。修法：裸文件名先在本会话改动或提到过的文件里找唯一匹配，找不到或不唯一就不做成链接，至少不要回落到打开根目录。
- **B-32**　从桌面启动的 Claude Code 会话永远不能看浏览器截图，`browser_observe(vision/image)` 返回"当前模型不支持视觉输入"。`coding/src/external-runtimes/session-factory.ts:357` 要求协商出 `toolResultImages`，而 `claude-code/runtime.ts:586` 只认 Claude Code init 消息里的 `capabilities.toolResultImages`。真实的 `claude` 二进制里没有这个字段（12-17 本机核过），`claudeStreamJsonAdapter.intrinsicCapabilities` 也没写这一项。模型表里 `sonnet/opus/haiku` 标了 `supportsVision: true` 也没用。
- **B-33**　电脑操控只带 `element_token` 不带 `pid` 的点击，被报成 `computer_input_refused (app-permission)`。12-18 复查会话 `s-mxr66oi8-f6dba592`：14 次被拒全部没带 pid，其中 `click`/`set_value` 只带 token 10 次，`clipboard_read` 2 次，无参 `get_desktop_state` 2 次；同会话带 `pid` 的操作全部成功。另有 4 个会话也出现，各 2–5 次。`input-gate-policy.ts` 的 `applicationTarget()` 没有 pid 就返回 `undefined`，`cua-activity-proxy.ts:785-806` 里 `undefined !== null` 照样进授权分支，`stillAllowed` 为空，就按 app-permission 拒绝。
  - **为什么频繁**：驱动给 `click` 的 schema 写着 `pid: "Optional with element_token (it carries the pid)"`，还推荐先用 element_token。模型照说明省掉 pid，正好撞上代理的要求，两边规则互相矛盾。带不带 pid 全看模型当次怎么写，所以看起来时好时坏。拒绝文案又写着 "could not authorize ... Stop and report this result"，模型以为权限被关，停下来让用户去查设置，每次都要人介入。剪贴板和桌面截图不属于任何应用，开了应用授权后必拒。
  - **根因来历**：`9f272cc1d`（12-02）上线"逐个应用授权"，当时判断不出应用的操作（含剪贴板、桌面截图，见 `input-gate-policy.ts:317`）一律拒绝，在逐个批准的设计下合理。同天 `e2eb7cf1a` 改成"打开电脑操控即全部同意"（`app-grants.ts` 类注释），删了逐个批准，却没删"判断不出应用就拒绝"。现在 `authorize()` 实际只做 4 项检查：① 本轮还在跑；② 黑名单（终端、钥匙串、密码管理器、系统登录框）；③ 不操控 CodeShell 自己；④ 同一应用一次只一个操作。只有 ②③④ 需要知道目标应用，代理却把 4 项绑在一起，拿不到应用就连 ① 都不查直接拒。`e2eb7cf1a` 也修过一次同类 app-permission 误报，这是第二次。
  - **修法（和 B-38 一起做，同一分支）**：
    1. **拆开检查**：所有调用都查 ①；能确定目标应用时再加查 ②③④。`ApplicationGrants.authorize()` 允许不传目标应用（只查活跃轮次和 pending）；代理里 `target === undefined` 不再直接拒。
    2. **token 反查 pid，和驱动说明对齐**：不能用现成的 `tracker.elementWindowId()`，它的元素位置 15 秒过期（`cua-activity.ts` 的 `GEOMETRY_TTL_MS = 15_000`），模型读完界面常常要想十几秒才点，会经常查不到。改为代理自己维护"快照 id → pid/window_id"表（有容量上限，按快照计不按时间计；observer 关闭也保留），数据来自每次 `get_window_state` 返回里的 `snapshot_id=… pid=…`，token 前缀就是快照 id。查到的 pid **写进真正转发给驱动的参数**，不只用于授权判断：万一代理查错，驱动会因 token 和 pid 对不上而报错，不会出现"按 A 应用授权、实际操作 B 应用"。前提：实测固定版本驱动遇到 pid 与 token 不匹配时确实报错（本地没有驱动源码）。查不到时拒绝原因改成新的 `target-unresolved`："无法从 token 确定目标应用，请带 pid 重试"。
    3. **改提示文案**：除 `user-stop`、`session-cancelled` 外，其他拒绝原因的说明去掉 "Stop and report"，改成告诉模型下一步怎么做。
    4. **不改**：`run_steps` 里仍不允许混入剪贴板、桌面截图步骤，批处理必须绑定同一个应用。
  - **验收**：`cua-activity-proxy.test.ts` 补用例：只带 token 的 click/set_value 放行，且转发参数里带上了 pid；token 查不到时报 `target-unresolved`；token 指向黑名单应用时仍拒绝；轮次结束后任何调用都拒绝。再用真实驱动重放本会话里被拒的几类调用。按 CODESHELL.md，从最新 `origin/main` 开 worktree 和任务分支来做。
- **B-38**　开了应用授权后，桌面级电脑操控调用（`clipboard_read`、`scope: "desktop"`、无目标的 `get_desktop_state`）必定被报成 `computer_input_refused (app-permission)`（会话 `s-mxr66oi8-f6dba592`：12-17 共 4 次；12-18 16:47 用户明确要求"读下剪贴板"，又被拒 2 次）。这些调用不属于任何应用，`applicationTarget()` 返回 `undefined`，按应用授权永远过不了。`clipboard_read` 的 schema 只有 `include_text`、`session`（`additionalProperties: false`），连 pid 都传不了，所以 B-33 的对齐修法救不了它。现在开了应用授权，剪贴板就等于完全不能用：点"复制"拿 Secret 这类流程只能让用户手动粘贴回来。根因同 B-33 的"根因来历"。
  - **修法（随 B-33 第 1 步"拆开检查"一起做）**：
    1. **剪贴板**：`clipboard_read`/`clipboard_write` 只查"本轮还在跑"，不再要求目标应用，也不加单独的设置开关。防读到密码：`clipboard_read` 的返回本来就列出剪贴板上的类型，代理检查到 `org.nspasteboard.ConcealedType` 或 `org.nspasteboard.TransientType`（1Password 等密码管理器写入时带的业界约定标记）时，把文本去掉，换成"剪贴板内容被密码管理器标记为隐藏"。不需要改驱动。
    2. **桌面截图 `get_desktop_state` / `scope: "desktop"` 的读取**：只查"本轮还在跑"后放开。单窗口截图本来就允许，多出来的风险只是可能拍到黑名单应用的窗口；以后可以用 `list_windows` 拿到黑名单应用的窗口位置，在截图上涂黑。
  - **验收**：剪贴板读写在轮次内放行、轮次外拒绝；带隐藏标记的剪贴板内容不返回文本；桌面截图在轮次内放行。
- **B-40**　电脑操控的受保护内容现在没有任何放开的办法，用户想用时只能手动拷贝（12-18 用户定）。受保护内容包括：带隐藏标记的剪贴板内容（B-38）、`app-grants.ts` 的 `forbidden` 黑名单应用（终端、钥匙串、1Password/Bitwarden/KeePassXC、系统登录框 SecurityAgent/LocalAuthentication 等）、CodeShell 自身（`isControlHostApplication`/`selfBlocked`）。12-18 用户定：**全部都能由用户放开，没有"始终不开放"的内容**；默认仍然拦，放不放由用户决定。分三档，依赖 B-33/B-38 先做完：
  1. **默认**：B-33/B-38 修完后，普通剪贴板和普通应用在本轮内直接放行，网页"复制"按钮拿 Secret 这类流程不再需要人工。受保护内容默认仍拦。
  2. **当场确认**：碰到受保护内容不再直接拒绝，在 CodeShell 里弹确认卡片，模型的调用挂起等待：〔允许这一次〕〔本会话内都允许〕〔拒绝〕。"本会话内都允许"在会话结束时失效。卡片写清是什么内容或哪个应用（如"读取 1Password 标记为隐藏的剪贴板内容""操控 Terminal"）。代理要支持"等审批"而不是立即返回拒绝，等待期间受用户叫停、任务取消、超时约束；超时或拒绝时返回明确原因，文案不写 Stop。
  3. **设置里长期放开**：电脑操控设置加"允许读取密码管理器隐藏的剪贴板内容"，以及"允许操控的受保护应用"，按应用逐个勾选，覆盖黑名单里的每一项和 CodeShell 自身。默认全关。
  - **用户需知道的风险**（在设置项和确认卡片上写明，不作为禁止的理由）：放开 CodeShell 自身后，AI 能点 CodeShell 自己的审批按钮，等于可以自己批准自己，第 2 档的确认卡片也会失去作用；放开系统登录框后，AI 能输入或点击系统密码框、指纹框。这两项的设置说明要比其他项更醒目。
  - **验收**：三档各自生效；"允许这一次"只放行一次调用；"本会话内都允许"在会话结束后失效；设置开关关掉后立即恢复拦截；放开 CodeShell 自身的开关在设置里有醒目的风险说明。
- **B-34**　内置浏览器后台标签页里，只要页面上有一个敏感输入框（密码、`one-time-code`），每次快照都会把整页暂停（`main/browser-driver/background-runtime.ts:419` → `pauseTarget`）。结果是 `resume_control` 之后一拍快照又被暂停，同页的普通输入框（如"全名"）也填不了。面板标签只拦敏感输入框本身（`This field requires human input`），两边粒度不一致；应统一成只拦敏感输入框。
- **B-35**　monday.com 等站点把内置浏览器判成"不支持的浏览器"。`main/browser-host/index.ts:145` 只有在调用方传了 `userAgent` 时才设置，而目前没有任何调用方传，所以用的是带 Electron 标记的默认 UA。

### 根因未定，先查再定

- **Q-01**　会话进入"恢复未完成"后没有自动恢复，只能手动核对或重启。12-08 那次卡死近 5 小时的触发点（被接管的运行仍发布失败终态）当天已修，但输出日志为什么会被别的运行接管没有查清。
- **Q-02**　宠物插拔显示器后看得见但拖不动（12-14）。跨缩放已排除，需要真机插拔复现。
- **Q-03**　worker 输出静默约 300 秒后集中爆发。
- **Q-04**　性能，三处结构都还在，先测量再决定：快聊用完整模式复制父会话，长会话下首轮输入很大；外部模型每轮都先读历史、生成交接文本，再判断能否复用实例；桌宠气泡的入口静态加载整个工作台。
- **Q-05**　电脑操控三条（12-10 会话复盘，需要真机）：Chrome 新标签页是扩展页时，往地址栏写值被驱动以"无法证明控件属于目标窗口"拒绝，操控说明里还没有"改用 ⌘L 再输入并回车"的指引；等待控件时角色与控件类型不符会白等 10 秒，应立刻失败并说明原因；后台点网页链接时应优先选链接元素。后两条的判断在外部驱动里，仓库内看不到。
- **Q-06**　外部会话把浏览器交给用户、用户交还之后，没有自动进入下一轮（12-17 会话 `s-mxr66oi8-f6dba592`）。handoff 任务在 06:53:50 正常完成：`background-job-history` 里 `status: completed`，属主是主进程，主日志有 `background_work.finished`。但直到用户 45 秒后手动发消息，都没有新一轮，transcript 里也没有注入的结果。本机所有会话都从没出现过 "The user returned the browser" 的注入，这条路径可能从没走通过。`external-runtime-lifecycle.ts` 里 `maybeWakeForBackgroundWork` 和 `BackgroundContinuationController.canContinue` 的几个闸门（`sessions.has`、`lifecycle.active/faulted`、Goal 状态、`backgroundWakePaused`）跳过时都不写日志。先补日志再复现。

## 二、Roadmap

### 近期主线

- **R-1**　会话设置单一权威 + 手机打开会话（12-15 已定）。权限和模型存进新会话目录，主进程为唯一权威，桌面和手机读同一份；手机只看最近、上滑再加载。解决切换会话时权限按钮先变绿、闪"不支持权限模式"，以及手机开会话卡很久。不做界面层补丁。
  - 第 1 步的设置存储、生效值解析和目录读写已随 [#851](https://github.com/cjhyy/codeshell/pull/851)、[#856](https://github.com/cjhyy/codeshell/pull/856) 合入集成分支。
  - 第 2 步已随 [#853](https://github.com/cjhyy/codeshell/pull/853) 合入集成分支。主进程按本轮实际权限和模型发送，渲染层不再代答审批（B-19）。
  - 第 3 步：桌面界面改读目录，闪烁到这一步才消失。
  - 第 4 步的新建会话登记已随 [#852](https://github.com/cjhyy/codeshell/pull/852) 合入集成分支，覆盖 Claude Code、Codex 和无项目会话。B-15、B-16 还需在客户端迁移时验证打开、重试和模型回显。
  - 第 5 步：日志校验改增量。第 6 步：摘要视图。
  - 手机首次打开已登记的会话时直接读最新一页，没有新内容时不刷新界面（#833）。客户端切换到新读口前，未登记的会话仍走旧路径。
  - 终端里只读观察的 Claude Code 和 Codex 会话随重写第 8 步接入统一读口，按方案 §13.6 验证接管后不重复显示。
- **R-2**　整屏截图跟随电脑控制开关 + 审批记录扩展（12-15 已定）。先让整屏截图不再被应用授权拦截并记入审批日志；再把自动放行和超时全面记录、加高危判定；最后做高危按轮提醒和审批页分区。
- **R-3**　手机输入区对齐 Codex App（12-10 登记）。斜杠命令候选、批准方式面板、模型和推理强度切换、新建会话显示执行位置、「＋」改浮框。
- **R-4**　手机中继改消息级传输（12-10 定方向，方案未出）。
- **R-5**　派发任务的工作树和分支回收。现在任务结束后工作树和分支都不回收，越积越多。任务结束且内容已进 main 时自动删除；一个任务不要同时建 `worktree/` 和 `codex/` 两个分支名。和 B-05、B-06、B-22 是同一块代码。
- **R-6**　Mimi 可打断的语音控制（12-16 有设计稿，未进仓库）。

### 进行中的开发与核查

- **PF-5**　[跨包读取复核](docs/todo/post-014-combined-03.md) 17 个文件 219 项通过。已用四版真实工具声明回放升级和降级，90 次调用逐名核对通过，保留实际安装验收。Desktop 设置、项目、快照、终端，Host 房间及 Server 面板、后台服务等路径已纳入候选。临时文件在发布前核对身份，核对与改名之间仍有竞态窗口。[D15 的单次批准](docs/todo/post-014-combined-03.md)已接入实际调用，持久授权和新增工具审核另验。
- **IN-11**　稳定 CI，[B13 核查](docs/todo/post-014-b13-ci.md)。已修：测试隔离（`8178a2639`、`98333ea00`，Git 工作树四文件两次各 42 过，第 89 组默认入口两次各 76 过）；account-github-link 偶发（回归 `00edc9363`，修复 `108783541`，本地 30/30；读取早于回调的反向交错，回归 `edc11ba49`、修复 `9f6028ac4`）。模拟 DOM 混跑污染（OpenAI SDK 误判浏览器环境）：`withoutMiniDom` 按作用域恢复安装前全局描述符，替代 `f318ae763` 的裸删 window（`028d12096`，原 12 文件同序反序各 359 过）。已过时：手机 workflow 已有下载重试和 App typecheck，lint 基线已按文件和规则计数（#522）。PR #828 的前三轮 Ubuntu 日志均确认 optimization-lab six-case、Chat 两账号同消息 ID、Core Hook provenance 并发用例通过。Hub 部署冒烟和 Web 目录选择器两种模式在第二、三轮均通过。[目录选择器与恢复证据](docs/todo/post-014-ci-recovery.md)记录了触摸误投的修复。复查 8 次手机构建失败，未见标准 HTTP 状态行漏重试，保留原脚本。SIGKILL 原因待查。RC1 修复了面板存储测试缺少依赖、审批页标题变化、未开启云聊天时重复的电脑选择器和 Android 单测误用生产版 React 的问题。第二轮 Android 163 项测试通过，Gradle 首次解析 Foojay 插件失败，[同一提交重跑](https://github.com/cjhyy/codeshell/actions/runs/49560995223/attempts/2)后 Android 与 iOS 均通过。自动化保存失败重复提示与 ACP 用例依赖 macOS 本机文件的问题已在第三轮 Ubuntu 通过。独立验收中批注脚本缺构建依赖的问题已补修。[第六轮 Ubuntu](https://github.com/cjhyy/codeshell/actions/runs/49587885683/job/152697601827) 的 CUA 代理测试出现一次管道中断（`EPIPE`），未记录退出信号。同目录树前三次 Ubuntu 运行的该用例均通过，本机按原分组复跑两次各 327 项通过。原因未定，保留原断言。
- **HO-11**　阶段出口检查
  - **J1 / O20**　[历史事件和恢复证据](docs/todo/post-014-ci-recovery.md)显示，外部运行在原生运行尚未结束时接管，原运行的可见输出缺少配对帧，离线对账补回四帧后恢复。候选的六个恢复测试文件 117 项通过。历史安装包版本、独立的 no recorded anchor 及绕过锁的连续并发写入仍未确认。J2–J7 已修。
  - HO-4–7 漂移复核（12-15，不重做）：Host 外部运行时端口与提交、输出收件人、主进程只读观察 Host 输出、共享调度、Dream、规则调度与目标派发 8 个定向文件 74 过，未见漂移；真机验收仍归 RL-7
  - D5 两项限制已写明（分代重建与清单、每个数据根唯一维护者），无需再补
- **HO-8**　[命令准入与断线处理](docs/todo/post-014-ho8.md)已核实 16 个命令在 Host 检查权限。未发送和结果未知均不自动重发。插件与市场的 10 个方法已支持工作台窗口直连 Host。旧版可走原入口。已核对技能缓存清理和 Mimi 八项读取。技能直连仍需通知 Main 清缓存，Mimi 写入仍有转发。原生输入已在隔离 Electron 窗口验过提交前和提交后断开端口（`ca268c021`）。一次未发送，一次结果未知，均未重发。实际切网和 Host 重启归 RL-7。
- **FE-10**　[在线与一次性任务](docs/todo/post-014-fe10.md)已修复服务停止后防休眠未释放的问题，支持本地回执、步骤回放与附件读取。[首轮 Linux CI](https://github.com/cjhyy/codeshell/actions/runs/49553527024) 已验证 Docker 完成、取消、回收与回执恢复。运营方主机待验，手机四项归 RL-7。远端对象存储仍在 1.0 草案内。

### 待决定

- **PA-6**　Linux services 候选 workflow 修好还是整体取消，尚未确定（services CI 要花钱，不经同意不跑）
- **1.0 路线图**　草稿和实施手册未进仓库，其中的待定项大多还没确认。
- **三个未合入的分支要不要捡回来**　手机聊天设置与活动展示（12-15）、Q-02 的一次修复尝试（12-14）、外部运行时注册表草稿（12-07）。均未推送，只有本机存档。

## 三、发版与真机验收

本轮核实为已修、只差在装机包上确认一次的：

- 桌面原生会话第二条消息被拒：输入字段清单已补上数字人选择。确认继承、不使用、指定三种选择都能连发两轮。
- 运行中回答 Goal 提问后，后续输出画到用户气泡上方（#825 加整合提交）。确认同一段输出接在回答下面。
- Mimi 工作台重复显示委派结果：改成按行只追加一次的聊天记录后不应再出现。确认手机发起委派再追问的场景。
- Mimi 小窗漏显示失败、提前结束"正在回复"。确认主回合输出中追加消息失败时，小窗显示错误且"正在回复"保持到真正结束。
- 退出顺序：退出后日志里不应再出现 `Desktop Host is unavailable`。

只在准确的最终候选上做，未过不关闭。源码已核但只差实机的项都挂在这里，不能凭源码宣称验收通过。Windows 保留冷启动、真实更新、打包原生插件和 Server 正式包验收。

- **RL-1**　macOS 签名与公证（D22：Windows 不签名）。需证书
- **RL-5**　用最终候选重跑 release UI acceptance
  - **EX-1**　[统一待处理入口](docs/todo/post-014-ex1.md)已接入工具审批、提问、浏览器接管与面板授权。角标按到期时间更新。与 #825 联合验证的 13 个场景通过。正式包验多窗口切换、撤销和后台确认框的打开时机，原生对话框仍是唯一确认入口。
  - **MO-1**　共享 Web 与手机的本地提示按语言重绘、Host 原话保留（`b950e5180`，随 `737174d85` 合入）。手机缺跑的两文件已补（native-terminal、paired-display-wiring 19 过，`apps/mobile/tests` 25 文件 161 过，见组合 03 续作），双语与 M1–M6 本地均有证据；按源码范围转候选验收，设备与账号见 RL-7、RL-8
  - **WE-1**　客户端按 `cloud.chat` 能力启用，流式、仅在服务端确认后停止、附件读取守护已实现（`b8b81a4ef`、`737174d85`）；换成不支持图片的模型后零发送并保留草稿和图片，切回正常发送（`d6c6fa406`，三文件 54 过、0 act 警告）。本地源码完成，真机与正式包验收另列于 RL-7
  - **WE-2**　技能提及本地已验证（`b69b28a9b`，composer-parity 13 项）；首页由 Web 组在 `d6c6fa406` 用无头 Chromium 按 390/1440 两宽 18 种状态实测，背景、跟随系统、手动选择与刷新后保持、对比度和溢出均通过。本地源码完成，真机与正式包验收另列于 RL-7
  - **EX-5**　代码已完成，从开发项移出：前五条（`6ec8a0f9c`、`e7e710946`、`af7913816`、`5e4a0a65d`、`e4687907a`），进行中原生运行按提交时会话路由（`720f31279`），工作区状态不可用时显示可重试提示、不显示旧授权、不误报目录移除（`57c7fbe63`，测试 `b6b0df6f5`），本地定向 226 过。在候选上验切换外部模型时运行中会话、切会话和恢复、中英文提示；正式包随 RL-7
  - **MI-6、MI-14**　与 RL-7 同验主页面和独立宠物窗口。首轮未结束时各显示一次“已合并”，重载不重复。归档、恢复和中断重启后侧栏与磁盘一致
  - **FE-1 / O31**　合入后同验 Focus 按事与日报、来源跳转、笔记保存与冲突、自动整理开关和手动周报。F1 真机见 RL-7
  - **FE-13 / O21**　按[压缩用例](docs/todo/post-014-b06a-turns.md)和[自动摘要复验](docs/todo/post-014-goal-integration.md)验手动与自动进度、一轮多次摘要、撤回与单次投递、切会话、失败、停止和冷重放
  - **FE-14 / O22、FE-15 / O26**　按[第二次组合](docs/todo/post-014-combined-02.md)验八条 Diff 范围、原始补丁、任务交付与旧快照。无模型执行能分页并检查权限，请求、执行和用量分开核对
  - **CT-1、CT-2、CT-3、CT-5**　验内置页、输入让位、全局停止、验证窗口和通知。人工交还后只恢复一次，关窗、撤销和断连不续跑。核对旧入口退出与不完整导入的保全
  - **PL-1、PL-3、PL-5**　验忽略 Hook 的原因、DK-16 审批入口、插件开关保存失败和重启生效
- **RL-6**　升级链：从 0.10.1 升到候选、rc 之间的应用内更新、Windows 和 Linux 的真实更新
- **RL-7**　正式候选包全量验收，清单见路线图 7.2
  - **MO-4、MO-5**　按 [B04 交接](docs/todo/post-014-mobile-b04.md)在真机验终端面板的真实键盘、系统挂起和网络切换；子任务引导与停止的旧端只读，外部 CLI 未接入原生控制
  - 按[桌面 Mimi 清单](docs/todo/post-014-b05a-mimi.md)和[复核与 Focus 交接](docs/todo/post-014-b05b-focus-im.md)核对补修已纳入候选。**O03、MI-5** 同验停止后迟到输出与重发隔离、worker 就绪后只消费一次、丢回包不重送
  - **HO-10、MO-6、OT-2 / O07、O19**　按[手机与 Goal 联合验收](docs/todo/post-014-goal-integration.md)在真机复核双端占用、三图拒收重试、回执、并发目标、跨会话状态、未打开房间审批和重连。核对输入与 Mimi 界面、相册、前后台和系统终止后的恢复范围
  - **TG-1–4、DK-24 / R21**　按[轮次复验矩阵](docs/todo/post-014-b06a-turns.md)与 O03 同验。核对 Mimi 等待与受阻、Claude Code 后台任务和排队、Codex 线程状态与仅展示的终端。实测 Goal 等待、取消、重载与退出后无残留
  - **TG-5**　验证普通和隔离后台 Bash 缺少 `background_behavior` 均拒绝，三种显式策略与前台行为保持兼容
  - **TG-6、TG-7 / O01、O02**　按[持久化与控制矩阵](docs/todo/post-014-b06b-goal-durability.md)在正式包和真机核对启动中编辑、暂停和 Stop，跨进程重载只显示已接纳输入。冷启动超时前未获接受的请求不执行，已接受而丢回包时只刷新核对，重复投递不再启动模型
  - **FE-12、FE-14、FE-15**　验独立检出、取消、续跑、交付和硬中断残留，Windows、Linux 下核对路径身份、配对端授权和冷读。缺来源不补造分支或提交
  - **CT-1、CT-2、CT-3、CT-5、PL-1、PL-3、PL-4、PL-5**　按[浏览器和插件矩阵](docs/todo/post-014-b08-browser-plugins.md)验系统快捷键、通知、旧分区、真实宿主能力、创作命令与随包资料。含[自动化撤回补修](docs/todo/post-014-b09a-cache-tui.md)，验证换代和断连，已领取写入结果不明时先重读
  - **PF-1、PF-2、PF-4、FE-16**　验项目权限变化、跨进程截断和重建、Goal 准入前后冷读、主列表与子代理切换。按[命令行矩阵](docs/todo/post-014-b09a-cache-tui.md)验推理强度、Hook、录音权限、Vim、字符宽度与流式命令
  - **IN-3、MI-8、MI-9 / O04、O29**　D1 绘制等待、真人打字时气泡让位和关闭恢复、渲染卡顿时光标采样、跨屏悬停和穿透。R05 同验移动形态待批计数、切换与跳转、热拔插、Space、全屏停止和截图保护
  - **MI-4、MI-7、MI-10、MI-11、MI-12 / O11、O28**　微信连发与两任务完成交错，用户优先、同路搭车、立即派活、回执不明不重复启动、按身份追加或修正及取消、单条确认。G1–G7 同验重要性、两倍估时、企业域名、绑定规则、外部 Notices 与 RequestMimiDelivery 的拒绝、授权和送达（D18）。D7 同验角色与设置、纯文本和“正在输入”
  - **F1（FE-1 / O31）**　用户在含 #804 和本批补修的候选上，实测外部运行时的整理、周报和 Focus 只读工具
  - **EX-3、PF-8、FE-3**　源码已覆盖：重建运行时保留后台任务（`7d0f21cdd`）和 MCP 接入（`5286ed6ad`）；缓存四项（`0dad815ca` 等九个提交）；等待与交互延迟 A–F（`7d0f21cdd`、`9121bff6d`、`756da782a`）。只在候选上复验，不重新规划整包，可选实验不挂回
  - **HO-11 trace**　本机装机复录 `bench:host-stream` 的 20 秒“滚动加输出”，主进程无 ≥16 ms 任务
  - **WE-3、WE-4 / O23**　账号偏好与语言跨端切号、生产兼容（跨仓）；固定候选测端到端延迟，Linux、Windows 正式包，反向代理（本地已有 `85c157225`、`847424a21`）
  - **PA-3**　三仓版本对齐，定出固定组合（需准确制品）
- **MO-2**　原生账号中继已有实现（主仓 `105a0bf85`、客户端 `7d038d363`）；据主协调者核对，服务仓 #88 已合入（本树无该记录）。不再等 Origin 方案决定，余部署和真机
- **MO-3**　推送：#637、#808 已合入，按 X4 并入账号服务，不新建独立网关。余 APNs/FCM 证书、订阅与撤销的真机验证
- **RL-8**　手机发行签名、上传、商店资料和截图、送审，官网下载入口（X18：集中真机后送审）
  - **MO-7 / D27**　签名设备上验首次使用入口与免配对演示，商店材料、上传与审核
- **RL-9**　依赖与安全扫描在最终候选上跑门禁

## 建议后置、暂缓与依赖外部

不在近期排期，ID 和找回入口见[清理对照](docs/todo/post-014-todo-triage.md#暂缓建议后置与依赖外部)：IN-14、EX-4、PF-10、PA-2、PA-4、FE-2、FE-4、FE-5、FE-6、FE-8、FE-11、无编号 WebRTC 直连。已定的只有 PA-2（Panel Web 适配搁置），以及 Link 真账号和新增 provider 暂停；其余是建议或依赖外部，没有取消。
