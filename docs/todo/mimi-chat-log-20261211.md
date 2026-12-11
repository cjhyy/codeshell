# Mimi 对话记录：桌面、手机、微信看到同一份消息

2026-12-11 · 已实施（分支 `codex/desktop/mimi-chat-log`，未合并）· 基线 origin/main `304eba0f0`

本文已按实际实现更新。和最初方案不同的地方，都在对应位置用「实现：」标出。

## 1. 为什么要改

12-11，一条委派任务的收尾回复发到了微信，但工作台没显示。原因有三处，叠在一起：

1. 收尾回复记成回执时，用的 key 是委派的内部启动 ID `mimi-launch-v1:…`，对不上任何一条消息（`main/shell/mimi-reports.ts`）。
2. 工作台对不上就不显示，也不报错（`renderer/pet/PetChatHost.tsx` 的 `selectPetChatRows`）。
3. 兜底的「重读磁盘」比写盘早发了约 0.16 秒（同一个文件里先广播、后写盘）。

按启动 ID 记下的收尾回复，走的都是这条路。

根本原因在结构。工作台上的一条消息，不是存下来的一条记录。每次渲染时，要从四路数据按 `clientMessageId` 拼出来：transcript（模型原话加宿主插进去的显示行）、实时事件、长任务库、委派回执。拼完再把模型原话换成宿主确认过的文字。手机端的 `mobile-remote/mimi-notes.ts` 又按另一套规则拼了一遍。`clientMessageId` 一个字段身兼五种含义：

- 用户消息
- 内部轮次
- 委派启动
- 委派
- 编码了来源的回执 ID

所以任何一个写入方改了 ID 格式，读的那边都会静默丢消息。每多一种回复（确认、收尾、更正、失败），拼接逻辑就得多一个特例。

聊天记录本来是个简单功能：按时间列出你说的和 Mimi 说的，标出发到微信的有没有送达。这份方案让它回到这个样子。

## 2. 三条规则

1. **屏幕上一条消息，就是记录里的一行。** 记录只追加。一行写下之后，只能改它自己的状态（排队、并入、送达、等补发、失败）或正文（更正）。不移动，也不顶替别的行。
2. **只有一个写入方，先写盘，再通知。** 写成功后，把同一批行推给所有窗口和手机。窗口和手机打开时先订阅推送，再读文件，按 id 合并。实时看到的和重开后看到的，永远一样。
3. **发到微信的，也是记录里的一行。** 这一行带上「要发到哪」，投递结果写回这一行的状态。微信 token 失效时，状态记为「等你在微信说一句」。你下次从微信发消息，就按原文补发，不交给模型转述。

读的一方（桌面、手机、投递）都不解析 id，也不推断哪条替换哪条。

## 3. 记录长什么样

**文件**：sessions 根目录下的 `.mimi-chat/<Mimi 的 SessionId>.jsonl`，例如 `~/.code-shell/sessions/.mimi-chat/pet-<id>.jsonl`，和 `.model-traces` 放在一起。

实现：最初方案放在 Mimi 的会话目录里（`sessions/pet-<id>/chat.jsonl`），这样不行。Core 判断一个 Session 在不在，只看它的目录在不在；在，就去恢复。你的那一行要在 Mimi 开始这一轮之前写下。新装或 Mimi 换了新 Session 时，worker 还没建这个 Session，记录一写就把目录建了出来，她的第一轮会因为找不到 `state.json` 失败。`e2e-mimi-immediate-work.mjs` 抓到过这个问题。

每行一个 JSON：

```ts
type MimiChatLine =
  | { seq: number; op: "add"; entry: MimiChatEntryInput & { at: number } }
  | { seq: number; op: "set"; id: string; at: number; patch: MimiChatPatch };

interface MimiChatEntryInput {
  id: string; // 写入方给定；同一来源固定，重复 add 忽略
  who: "you" | "mimi" | "system"; // divider 用 system
  kind: "text" | "progress" | "work" | "notice" | "divider";
  text: string; // 给人看的正文；失败行写给人看的说明
  at?: number; // 不给就用写入时间
  from?: string; // who=you：「desktop」「phone」或渠道名
  attachments?: MimiChatAttachment[]; // 图片、文件、二维码，最多 8 个
  answers?: string; // 回答的是你哪条消息（填那条的 id），只比较，不解析
  before?: string; // kind=divider：读到这一行时，分隔线画在它前面
  work?: { sessionId: string; title: string; taskId?: string; workspace?: string; resumed?: true };
  input?: "queued" | "merged"; // who=you：排队、已并入进行中的一轮
  delivery?: Delivery; // 要发到外部渠道的行
  error?: string; // 原始错误，只用于排查
}
// 读出来的行另带 seq（加它的那一行的序号，也就是显示顺序）、rev（最后改它的那一行的序号）和 edited。

interface Delivery {
  channel: string; // 例如 "wechat"
  state: "sending" | "sent" | "waiting" | "failed";
  key?: string; // 发送队列里的 key，结果按它写回
  reason?:
    | "stale_context" | "rate_limited" | "auth_expired" | "unauthorized" | "rejected"
    | "expired" | "revoked" | "unconfirmed" | "unknown";
  detail?: string; // 渠道给的简短说明，悬停时显示
  sentAt?: number; // 补发出去的时间
}

// 按 JSON Merge Patch 合并：给了的字段覆盖，null 表示清掉
interface MimiChatPatch {
  text?: string | null;
  input?: "queued" | "merged" | null;
  delivery?: Delivery | null;
  error?: string | null;
  edited?: true | null;
}
```

实现：`input` 没有 `failed`。你的消息没发出去时，失败只显示在发它的那个窗口或手机上，直到记录里出现这一行。

**id 怎么取**（只有写入方用，读的一方不解析）：

| 内容 | id |
|---|---|
| 你的消息 | 它的 `clientMessageId`：桌面窗口生成的 id；手机是 `mobile-<uuid>`；微信等渠道是 `im:<渠道>:…`，由渠道消息派生 |
| 一轮里工具调用前的话 | `progress:<你那条的 id>:<序号>` |
| 一轮的回复 | `reply:<你那条的 id>` |
| 这一轮失败 | `error:<你那条的 id>` |
| 你点了停止 | `stopped:<你那条的 id>` |
| 派活卡 | `work:<委派的 clientMessageId>` |
| 委派收尾 | `closure:<taskId>:<attempt>` |
| 早报 | `brief:<kind>:<日期>` |
| 提醒 | `notice:<记录 id>` |
| 会话汇报 | `report:<reportId>` |
| 分隔线 | `divider:<segmentId>`；记录开头那条说明是 `divider:history` |

**读和写的细节**：

- 读的时候跳过坏行（写到一半崩溃留下的）。写之前，如果文件末尾不是换行，先补一个。
- 从文件尾部按字节分页，默认一页 60 行，最多 200 行。读出来后，把 set 行合并进对应的 add 行。如果 set 指向的行在更早的页里、还没读到，先存着，翻到那一页再合并。
- 同一个 id 只加一次。写入方重复写（重试、Host 重启）不会多出一行。已有的 id 从文件最后几 MiB 里记，远大于任何重试的跨度。
- 旧记录不迁移（12-10 已定不兼容历史数据）。Mimi 之前聊过的，记录第一行是 `divider:history`：「更早的对话不在这里，Mimi 自己仍记得。」模型用的 `transcript.jsonl` 不动。

## 4. 谁写

写入方只有一个 `MimiChatLog`（`main/pet/mimi-chat-log.ts`），在 Desktop Host 的 activity history worker 里。它用自己的串行队列，不排在转录搜索这类慢读后面。

- 业务方法：`mimi/chat.append`、`mimi/chat.update`（改正文、`input`、`edited`）、`mimi/chat.delivery`（按发送队列的 key 写回投递状态）、`mimi/chat.read`。实现：最初方案是 add、set、read 三个。
- Host 内部还有 `mimi/chat.turnProgress`：一轮结束时，从 transcript 尾部读出这一轮里工具调用前说的话，写成 progress 行。
- 写成功后才推送这次写入的所有行。窗口收到 `pet:chat-event`（`{kind: "chat-lines", petSessionId, lines}`），手机收到 JSON-RPC 通知 `mimi/chat.changed`（同样的 `petSessionId` 和 `lines`）。一轮的行一次写完、一次推送。

写入点：

| 时机 | 写什么 |
|---|---|
| 你在桌面、手机、微信发消息 | 先写你那一行，再开这一轮。排队、并入用 update 改 `input` |
| Mimi 一轮结束 | 按顺序写：工具调用前的每段话（progress），再是这一轮的回复。回复优先用宿主确认过的文字（GatewayReply、DelegateWork 的回复、`authoritativeReply`），没有就用模型最后一段。用过回复类工具后模型再说的话，不记 |
| 派活成功 | work 行 |
| 委派收尾（`mimi-reports.ts`） | `closure:` 行：answers 是要这份工作的那条消息（或 Mimi 回复的那条），带上任务的 work；要发到渠道的带 delivery |
| 更正结果（result-updated） | update 原来那一行的 text，标 edited，界面显示「结果已更新」。不重发微信 |
| 早报、提醒发到微信 | notice 行，带 delivery |
| 会话请求转发（RequestMimiDelivery → SendMessage） | 实现：SendMessage 改走 `router.sendMessage`，固定发到 Mimi 选的目标，同样是一行加 delivery；工具回执只说发到了哪 |
| 新对话、段落切换 | divider 行 |
| 这一轮失败 | error 行：给人看的说明，原始错误放 `error` |
| 你点了停止 | 已经说出的话照常记下，末尾 stopped 行 |

内部轮次（收尾、汇报）只记宿主确认过的文字，不记模型的中途话。

你发起的每一轮，结束时至少写一行：回复、失败或「已停止」。没有可显示的回复，也写一行说明。草稿要靠这一行才能收尾，见第 6 节。

实现：消息并入正在进行的一轮时，worker 一报 `steer_injected`，就把你那一行标成 merged，不等这一轮结束。没收到这个事件的，这一轮结束时再确认一次。最初版本只在结束时标，这一轮进行中两个窗口一直显示「已排队」（`e2e-mimi-steer-windows.mjs` 抓到过）。改之前，这个状态由窗口自己看事件实时标。

## 5. 谁读

- **桌面**（工作台、小窗 `PetDesktopWindow`、工作概览）：通过 `pet:chat-read` 读最新一页，通过 `pet:chat-event` 收推送，按 id 合并（`renderer/pet/mimiChatView.ts`）。一行就是一个气泡。另外有一个草稿气泡，规则见第 6 节。概览里按消息分组的派活（字段名仍叫 `delegationReceipts`）也从记录派生。
- **手机 Mimi 页**：读同一份记录。
  - 读：`GET /api/v1/mobile-workbench/mimi/chat?beforeSeq=&limit=`，一页最多 200 行。推送走手机已有的连接，方法是 `mimi/chat.changed`。
  - 每次打开 Mimi 页、每次重连，都重读最新一页（断线期间的推送收不到）。读失败按 2、5、15、30 秒退避重试。连的是旧版电脑（这个接口返回 404）时，提示更新桌面端。
  - 发消息：`POST /api/v1/mobile-workbench/mimi` 只回 `{accepted: true}`，回复就是记录里的一行。`/mimi/notes`、`/mimi/reply` 和手机上的回复兜底都删了。中间那句回复丢失（MB-5）的问题随之消失。
  - 实现：早报和提醒（kind=notice）在手机上仍放在「Mimi 最近活动」页，不进对话，这是之前定的手机端做法（`apps/mobile/scripts/mimi-notices-smoke.mjs` 守着）。收尾回复是普通的 text 行，进对话。
  - 手机端的读法是一份拷贝，因为 Metro 不能引用桌面包。根目录的 `tests/mobile-mimi-chat-parity.test.ts` 让两份代码跑同样的读、推送、翻页和断线后重读，结果必须一致。
- **投递**：见第 7 节。

## 6. 草稿（正在说的话）

记录里只放写定的话。正在流式输出的文字叫草稿，只在桌面显示，规则如下：

1. 草稿是这一轮里还没写进记录的流式文字，来自现有的流事件。
2. 这一轮用过回复类工具（GatewayReply、SendMessage、DelegateWork、BindConversationSession）之后，草稿只显示「正在确认…」，不显示文字，免得「已发送」这类还没确认的话闪一下。
3. 流结束（turn_complete、error 或停止）后，草稿先留着，等记录里出现 `answers` 等于这一轮那条消息的行，再清掉。流的结束事件来自 worker，记录的推送来自 Host，走两条通道，谁先到不一定，所以不能在流结束时直接清。宿主一轮的行一次写完、一次推送，因此不会出现只到一半的情况，也不会出现草稿先消失、中间空一下的情况。
4. 内部轮次（收尾、汇报）不显示草稿文字，只显示忙碌状态，流结束就清。

草稿不落盘，手机上不显示。手机看到的是一轮结束后写定的行（progress 和回复）。一轮进行中的段落要不要实时写进记录、让手机也能看到进度，这份方案不做。以后要做的话，草稿改成只显示最后一条写定的行之后的流。

## 7. 投递：发到微信

不另做队列，扩展现有的网关发送队列 `main/im-gateway-outbox-deliveries.ts`：

1. **Mimi 发往外部渠道的东西都走它**：GatewayReply、收尾回复、汇报、SendMessage、通知和早报。SendMessage 原来走直发路径，已经并进来。
2. **原因码**：中继按平台的拒绝原因上报 `stale_context`、`auth_expired`、`rate_limited`、`rejected`，微信和 Telegram 已经给拒绝打上标。其余由桌面判定：`unauthorized`；`expired`（等得太久，过期了）；`revoked`（补发前已经不成立）；`unconfirmed`（可能已经发出，但没能确认）；`unknown`。原来网关只回一句「notification failed」，12-11 早报失败的原因就丢在这一步（`packages/chat/src/notification-relay.ts`）。
3. **结果写回对应行的 `delivery`**：
   - 成功：sent。
   - `stale_context`、`auth_expired`：立刻记 waiting，不重试。
   - 其他明确拒绝：failed，带上原因。不自动重发，界面也不提供同一个 id 的「重新发送」（对应 DK-11）。
   - 实现：结果未知时记 `unconfirmed`，不算失败，也不重试、不补发。最初方案是用同一个 client_id 重试一次，没有做。
4. **补发**：你在某个对话里发来新消息，说明这个对话又能发了。先按时间顺序原文补发这个对话里所有 waiting 的行，每条前面加一行「补发 · HH:MM」，再让 Mimi 回答你这条。回答最多等补发 10 秒（`resendMissedFirst`），慢的照常发，但不再挡着回答。补发成功后写 `sentAt`，界面显示「已补发到微信 · HH:MM」。
   - 已经不成立的提醒（由 `staleReason` 判定）照旧撤销（revoked），不补发。
   - 补发出去的早报和提醒照常进 `recentProactive`，Mimi 知道自己发过什么。
   - 已知限制：补发按「同一个对话」匹配。发给你本人的，只在你私聊 Mimi 时补发；发到群或指定对话的，只在你在那个对话里说话时补发，指定了发送人的还要是同一个人。你一直不在那个群里说话，这一行就一直是 waiting。
5. **已删掉** `PetPendingNoticeSource`。它的做法是把错过的文字通知塞进 Mimi 上下文，让模型转述（通知设计 §8.7）；12-11 的早报就是被转述成回复里的一句「有条早报你刚才没收到…」，正文丢了。现在文字通知和带文件的通知一样，原样补发。`pendingNotices` 和它的回放也一起删了。

通知路由的策略不动：安静时段、上限、合并、你在不在电脑前。它负责决定发不发、发到哪，决定要发时就写一行，剩下的交给投递。

## 8. 删掉了什么

都已删除：

- `shared/pet-host-action-receipt.ts`：三种把来源编码进去的回执 ID，以及替换标记。它最后一个读者是手机的 notes 接口，随 PR 2 一起删。
- `main/pet/pet-host-action-completion.ts`：往 transcript 里写显示行。
- `main/transcript-reader.ts` 里给 Mimi 消息加替换标记的分支。
- `renderer/pet/PetChatHost.tsx` 的 `selectPetChatRows`，换成 `mimiChatView.ts` 里一行对一个气泡的映射。
- `renderer/pet/PetStateProvider.tsx` 里的 `hostActionReceipts`、`transcript-updated` 触发的重读，以及 Mimi 聊天的流折叠（只保留草稿要用的部分）。`delegationReceipts` 保留了名字，但改成从记录派生。
- `main/mobile-remote/mimi-notes.ts`、`/mimi/reply` 接口，以及手机端的合并逻辑和回复兜底（`apps/mobile/src/mimi-reply-fallback.ts`）。
- `broadcastPetChatTranscriptUpdated`。
- `PetPendingNoticeSource`（见第 7 节）。

## 9. 测试

- **记录本身**（`main/pet/mimi-chat-log.test.ts`）：顺序、重复 add 被忽略、set 正确合并、坏行跳过、分页、按 key 写回投递，以及写入不会建出 Mimi 的会话目录。
- **实时 = 重开**：同一个测试文件里的「what readers see live is exactly what they read after a reload」。桌面和手机两份合并代码，由 `tests/mobile-mimi-chat-parity.test.ts` 比对。
- **ID 由真实写入方生成**，不手写字符串。原来的测试全绿，就是因为手写的 ID 还是旧格式（直接把 `im:wechat:…` 当成 origin）。
- **投递**：stale_context → waiting → 收到新消息 → 按顺序补发，而且在 Mimi 回答之前；结果未知记 unconfirmed，不补发。
- **端到端**（真实 Electron 加本地 mock 模型，不在 CI 里，要手动跑）：
  - `e2e-mimi-immediate-work.mjs`：收尾回复作为一行推到窗口，之后读得回来，回应的是要这份工作的那条消息。实现：这条 e2e 从桌面本地发起，没有投递，所以不断言 sent；渠道上的投递状态由单元测试覆盖。
  - `e2e-mimi-steer-windows.mjs`：并入进行中一轮的消息，在这一轮进行中和重载后，两个窗口都显示「已合并」。
  - `e2e-mimi-companion-chat.mjs`：本机网关的回复是记录里的一行，Host 重启后读回来一样。

## 10. 分步

| 步 | 内容 | 状态 |
|---|---|---|
| 0 | 止血：`mimi-reports.ts` 改成先写回执，再广播重读 | 跳过：12-11 定直接做 1.0 第二步 |
| PR 1 | 记录本身；第 4 节的写入点替换；桌面工作台和小窗只读记录；删掉桌面的拼接逻辑 | 已完成 |
| PR 3 | 投递并进发送队列、带原因码、等你说话后补发、删掉 PendingNotice | 已完成 |
| PR 2 | 手机 Mimi 页读同一份记录，删掉 `mimi-notes.ts` | 已完成 |

三步在同一个分支上，都是本地提交，还没推送、没开 PR。跑 e2e 时又抓到两个问题，已修：记录位置（第 3 节）和「已合并」的时机（第 4 节）。

和 1.0 路线图的对应关系：

- PR 1 和 PR 2 是 CR-11（进度片段，桌面和手机读同一序列）的显示部分。顺带解决 MB-5，以及 DK-11 里「确定失败后不再给同一个 ID 重新发送」这一条。
- PR 3 路线图里还没有，建议新增一条。

## 11. 为什么不选另外两种

- **只修 key 和竞态**（就是第 0 步）：能让这一次的回复显示出来，但「一轮只能挂一条回执」还在。直接把 key 换成微信消息 ID，正文会把同一轮前面那句确认顶掉，这一点已经在 scratchpad 里复现过。下一种新回复出来还会丢。
- **继续从 transcript 推导，只把规则改成「按时间，不替换」**：比现在简单，但桌面和手机仍然各推导一遍，实时和重读仍然是两条路，ID 仍然一词多义。

## 12. 已定的取舍

- 旧聊天记录不迁移。Mimi 的 transcript 和记忆不受影响。
- 发到微信的通知也进对话记录，这样桌面、手机、微信看到的一致。只发桌面通知的不进。手机上的早报和提醒放在「最近活动」页，见第 5 节。
- 收尾回复按发生时间排在最后，不再插回原来那一轮。
- 内部轮次只记宿主确认过的文字；普通轮次里工具调用前的话，记成 progress。
- 错过的消息按原文补发，不让模型转述。
- 补发不设统一期限：回复和收尾一直等你回来再发；提醒和早报按现有规则（`staleReason`）判断是否已经不成立，不成立的撤销。
- 更正就改原来那一行，不重发微信。
- 收尾那一轮里 `DelegatedTasks` 被拒（只允许在你本人发起的轮次里读）是另一个问题，不在这份方案里。

## 13. 风险

- **写入点漏接一个，就会少一类消息。** PR 1 验收时按第 4 节的表逐行勾，并用「实时 = 重开」测试覆盖每一类。
- **投递并路要改通知路由的出口。** 只换「发」这一步，策略不动。
- **草稿和写定行之间切换时可能闪一下。** 第 6 节第 3 条已经规定了先后顺序。
- **记录比会话先写。** 你那一行在这一轮开始前就要写下，所以记录不能放在 Session 目录里，见第 3 节。以后往 sessions 下写 Mimi 的东西，也照这个办。
- **状态从渲染层挪到宿主，时机容易变晚。** 「已合并」就是例子，见第 4 节。挪一个状态时，要连同它发生的时刻一起挪。
