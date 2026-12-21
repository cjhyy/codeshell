# CloudProjectRuntime.test.ts → 云端项目改读 Hub v3

旧文件：`packages/desktop/src/renderer/runtime/CloudProjectRuntime.test.ts`（44 条）。新文件同名，夹具 `runtime/cloudHub.fixture.ts`：真实核心折叠 + 公开 v3 校验的 Hub 替身，经主进程 `cloudEnvironment` 接口形状接入，真实 SessionClient。

| 旧用例 | 结论 | 新用例 / 说明 |
|---|---|---|
| projects cloud history into scoped UI IDs and keeps native reducer output | 已搬 | shows the Hub's items for a listed Session under scoped UI ids |
| send streams through native reducer and rejects wrong environment/project/connection/session | 已搬（机制换） | live output comes only from the bound socket's notices…；send uses agent/run with only the run fields…。旧流事件不再显示，新路径按订阅编号和连接号过滤 |
| buffers stream during hydration and applies only notifications newer than snapshot | 机制已删除 | 快照加流缓冲改为 v3 的 open + subscribe + changes，水位由 SessionClient 管，见 session-client 的 `bind before subscribe…` 测试 |
| a new remote stream epoch reloads authority… | 已搬（机制换） | a reconnect is a new transport…：新连接重新协商并重新订阅 |
| stale selected-session hydration cannot replace the next session | 已搬 | a late open for the previous Session cannot replace the next one |
| approval and AskUser use remote request authority… | 已搬，不同 | approvals and model questions use the remote request authority…。不同：答完的提问从审批通道移除，回答由 Hub 历史条目显示，不在本地卡片上写答案 |
| pre-connect approval snapshots are retained… | 已搬 | pre-connect approval snapshots are kept… |
| incomplete remote history blocks send until a successful authoritative reload | 已搬（机制换） | a failed v3 read blocks send until a successful reload。旧的「截断快照」改为 v3 读取失败 |
| disconnect never resends an uncertain task and reconnect reconciles clientMessageId | 已搬 | a lost acknowledgment is never resent… |
| certain rejection restores unsent input; uncertain absent session restores only after reconciliation | 已搬，不同 | a certain rejection restores the input…。不同：旧用例用 -32001「会话不存在」判定未执行；新路径以 Hub 已登记、空闲且没有该输入编号的用户条目判定 |
| rejected text and files remain recoverable beside a newer draft | 已搬 | 同名 |
| restoring a rejected upload never drops files… | 已搬 | 同名 |
| offscreen rejection restores its own Session… | 已搬 | 同名 |
| an offscreen new Session rejected before persistence remains listed… | 已搬 | 同名 |
| uncertain absent input preserves both the submitted text and a newer draft | 已搬 | 同名 |
| send-completion history refresh preserves the next message's in-flight uploads | 已搬 | the refresh after a send keeps the next message's in-flight upload |
| a newer history refresh retires an older load without changing the selected Session | 已搬（机制换） | a manual refresh re-reads the selected Session and keeps it selected。新旧读取的先后由 SessionClient 处理 |
| automatic reconnect retires an interrupted upload… | 已搬 | 同名 |
| stop waits for remote authority instead of claiming local cancellation | 已搬 | stop asks the Hub and waits for its status… |
| switching away preserves draft/upload identity and uploads explicit bytes only | 已搬 | reconnecting keeps the selected Session's draft and upload identity |
| replays a real multi-page durable journal into native user/tool/assistant cards | 机制已删除 | 桌面不再读输出日志分页；Hub 折叠由 host 的 session-history 测试覆盖。界面结果见 the Hub's items fold tools and replies into one Session view |
| shared transcript projection folds native tools and assistant messages | 已搬 | the Hub's items fold tools and replies into one Session view |
| buffered live deltas join the journal once: committed runs come from the fold | 机制已删除 | 同「buffers stream during hydration」 |
| fails closed for truncated snapshots without a durable journal | 机制已删除 | 不再有截断快照；读取失败见 a failed v3 read…；拒绝打开见 a Session the Hub refuses to open fails closed… |
| fails closed when durable output is missing its exact legacy prefix | 机制已删除 | 旧前缀校验属于输出日志分页恢复，桌面不再做 |
| a cloud model question carries its deadline, keeps waiting remotely and records a skip | 已搬，不同 | 同名。不同：跳过后提问从审批通道移除，「已跳过」由 Hub 历史条目显示 |
| a spectator sees saved content, cannot send, and reloads authority when the run ends | 已搬，不同 | a spectator sees the Hub's items as they are published…。不同：v3 下运行中的会话直接看到已发布的条目，不再有「只显示已保存部分」的提示；运行中不能发送，运行结束后可发送 |
| an unproven truncated running Session stays restricted, then recovers after the run | 机制已删除 | 截断与证明属于旧快照，v3 没有 |
| a run that ends while the snapshot is in flight is reloaded exactly once | 机制已删除 | 运行结束不再触发整份重读，由订阅推送条目 |
| a still-running answer to the follow-up reload keeps the partial view without looping | 机制已删除 | 同上 |
| the end of another Session's run neither reloads nor touches the selected one | 已搬 | another Session's status neither re-reads nor touches the selected one |
| buffer overflow during hydration fails closed even with the hint | 机制已删除 | 没有本地缓冲 |
| a Web-owned Session is read-only on selection and never takes the draft | 已搬 | 同名 |
| the detail answer marks a Session the list has not caught up with | 不同 | 旧的 `session_detail` 回答带 `inputProtocol`；v3 的 open 结果不带，只读标记只来自列表行和 -32601 拒绝（见下一条） |
| a Session claimed by Web after selection keeps the refused input and turns read-only | 已搬 | 同名 |

旧文件其余 9 条（describe 内的辅助与共享构造）不是用例。
