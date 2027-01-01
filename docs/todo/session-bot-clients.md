# 用同一个 Session Host 聊数字人

桌面、配对浏览器和手机应用连接同一台电脑，在相同的已授权项目中打开同一条会话。独立 Web Hub 也使用这套 Session 服务，项目和聊天记录留在它自己的 Host。要接着电脑上的讨论聊，请使用该电脑的配对入口。

## 从桌面发起，在手机继续

1. 在电脑的数字人库里设置角色。给产品经理、前端工程师、测试工程师分别选择模型和能力。需要固定分工时，保存带团长的团队和步骤。
2. 在左上角选择 **Bot**，选项目，点联系人就能单聊。输入框保留文字、附件和当前设备支持的消息操作。模型、推理强度和工具由已有配置决定。需要查看执行过程、调整会话设置或使用 Goal 时切回 **Session**。
3. 点「发起群聊」，选 2 到 8 位数字人，指定一位团长。也可以直接选已有团队。写下目标并发送，Host 才会启动本次协作。每次发起都是独立的上下文。
4. 使用这台电脑的一次性二维码配对手机应用或浏览器。在聊天列表或侧栏切到 **Bot**，选同一个项目。在普通群聊中，看团长分派和成员回报。点击群信息中的头像去私聊。要查看某项群内任务、回答成员的问题或处理审批，打开「群内任务」里的对应记录，办完后点「返回群聊」。
5. 在自由群里试着发「请 @测试工程师，复测输错验证码后能否重试」。输入 `@` 或全角 `＠` 时，从候选中点选成员。桌面和网页可用方向键选择、回车确认，Esc 收起。中文句中可以直接写「请@测试工程师，复核」。点输入框旁的 @ 可以多选。重名时点选具体成员，确认输入框中的称呼和角标。直接输入配置名也可以，如 `@qa`。识别出的点名限定这一轮可派给谁，实际派发由团长执行。固定工作流按设定步骤执行，同一步的成员需要全部回报才会进入下一步。

在 Bot 模式下，对方正在回复时可以继续排队。需要改变方向时，在待发列表点「引导」或「全部引导」。后者会按顺序合并成一条消息，里面的点名也会按同一轮处理。希望分别派给不同成员时，请分开发送。想让新消息先于待发列表执行，可以切回 Session，在输入框点「引导」。这些操作由 Host 核对当前轮次和发送者，队列变化后请先检查最新内容。

### 想只和一个人沟通时

发起时选择「只和团长聊」。这次团队对话会记住该选择，可重复使用同一团队模板发起其他群聊。默认显示你和团长的消息，输入框直接发给团长。点「协作记录」可查看派单、交接背景和成员回报。团队信息里的成员名册只供查看。切回 Session 仍可按权限查看各段会话。

例如，前端发现验证码出错后无法再次提交。团长派测试复现时，可以在交接背景里写「前端已确认按钮没有重新启用，请核对二次提交」。成员有自己的上下文。系统只把明确写进派单的任务和背景发过去，不自动转发整段聊天或别处的私聊。

需要你决定时，团长对话会显示原始问题或审批，注明发起人。回答直接交给原请求所在的成员，成员完成后向团长汇报。工具审批只提供本次选择。团长没有替你授权的能力。断线后先核对仍在等待的请求，不自动重发决定。普通群聊仍从「群内任务」处理。

### 哪些内容会跟着走

| 内容 | 换到另一台设备后 |
| --- | --- |
| 已登记的单聊、群聊和已开始的成员任务 | 由同一 Host 根据项目和访问权限提供 |
| 尚未接单的成员 | 群信息可显示成员，还没有可打开的任务记录 |
| 消息、排队、审批、停止和回报 | 以 Host 的记录和当前操作授权为准 |
| 草稿文字、待发送附件、键盘状态和当前选中的视图 | 留在当前客户端。未发送的新聊天不会自动出现在另一端 |
| 独立 Web Hub 的工作区 | 需要连接那个 Hub 并使用对应的身份 |

### 草稿与连接

- 同一数字人可以有多段私聊。在聊天信息里打开历史，或另开对话。手机和网页会在当前连接身份下列出本机尚未提交的新聊天草稿。预览仅截取一行，只有附件时显示「附件」。换到新设备或重新配对后请先核对身份，未发送的内容不会跨设备恢复。
- 正在创建时可以继续输入。Host 确认收件人前，Bot 发送按钮不可用。断开连接后保留当前可见内容和草稿。若投递结果不明，先用原回执核实，避免重复提交。
- 首发前，联系人被移除或团队步骤、成员、称呼发生变化时，手机和网页会暂停发送。离开聊天后，可以在同一连接和项目的聊天列表里点开标有「暂不可发送」的草稿。网页可点「复制草稿」取回文字，手机可在输入框里长按选择。重新核对收件人后再发送。已经登记的群仍按该次启动时的名单工作，每次操作都重新检查访问权限。
- 使用外部运行时的数字人从桌面发起单聊。带团长的自动派单需要支持跨会话工具的原生运行时。没有团长的旧团队仍可在桌面按独立会话使用。旧 Host 无法提供联系人时可切回 Session。

## 实现入口

- [Host 选择和校验](../../packages/host/src/services/session-bots.ts) 在已有输入登记路径上解析角色、运行配置和任务范围。远端首发由 Host 分配地址。桌面已有本地成员草稿时，需要额外验证候选目录。重复提交沿用同一输入键。
- [Bot 目录](../../packages/core/src/session/bot-conversation.ts) 使用 Session v3/v4 的目录权限。公开投影包含配置名、称呼、角色介绍、启动限制、团队成员和步骤数。系统提示词、模型连接、具体任务指令、私有路径和未登记成员的地址留在 Host。
- [Session Client](../../packages/session-client/src/index.ts) 负责读取目录和成员信息。手机和网页共用[聊天投影](../../packages/web/src/hooks/useBotChats.ts)、[草稿列表](../../packages/web/src/hooks/useBotDraftList.ts)和[消息归属](../../packages/web/src/hooks/useBotMessages.ts)。切换界面不会新建执行队列。
- [工作流与桌面验证](session-role-workflow.md) 说明派单、回报、并发和恢复的边界。

## 复现联调

从仓库根目录运行。使用独立测试目录、回环地址和脚本化模型。验证的是交互、投递、状态和权限，真实模型的任务拆解仍取决于角色配置和输入。

```sh
bun run typecheck
bun run --cwd packages/desktop build
bun run --cwd packages/web build:app
node scripts/run-isolated-node-smoke.mjs scripts/smoke-bot-host.mjs
evidence=$(mktemp -d)
check_bot_conversation() {
  node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/$1-$2" "$1" "$2"
}
check_bot_conversation quick paired
check_bot_conversation quick paired-question
check_bot_conversation question lead
check_bot_conversation approval lead
check_bot_conversation quick paired-lead
check_bot_conversation quick paired-approval
check_bot_conversation namesakes bot
check_bot_conversation quick restart
check_bot_conversation parallel restart
```

安装[手机端依赖](../../apps/mobile/README.md)后，可以在真实配对流程中加入 React Native 的网页构建。

```sh
evidence=$(mktemp -d)
(cd apps/mobile && npm run typecheck && npm test && ./node_modules/.bin/expo export --platform web --output-dir "$evidence/mobile")
node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs "$evidence/paired" quick paired "$evidence/mobile"
```
