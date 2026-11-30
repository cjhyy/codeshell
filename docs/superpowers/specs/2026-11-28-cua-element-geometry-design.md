# CUA 元素定位能力恢复（cua-driver 0.66）技术方案

日期：2026-11-28 · 分支：`feat/cua-driver-0.66` · 状态：已实现（未提交、未装机）

## 1. 背景与问题

驱动从 0.34.1 升到 0.66.0 后，`get_window_state` 的默认输出从"结构化 `elements` 数组 + Markdown"改成了**只有 Markdown 树**（`tree_format:"markdown"`，默认 250 个节点）。Markdown 行里有 `[N]` 编号，但没有坐标。

CodeShell 有三处依赖元素坐标，升级后都失效了（不报错，只是退化）：

| 依赖方                                                                | 用途                                                                      | 现在的退化                                                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `CuaActivityTracker.target()`（`cua-activity.ts`）                    | 用 `element_token` 点击、写值时，事先算出目标屏幕位置，让 Mimi 提前走过去 | 拿不到目标，只能等驱动光标动了再采样追（80ms 一次，慢半拍） |
| 避让区域 / 舞台（`stage-model.ts`、`app-profiles.ts` 的 `keepClear`） | Mimi 不挡住正在操作的控件；按元素类型（文本框、链接…）决定站位和动作      | 避让失效，可能挡住操作目标                                  |
| 网页空树重读（`web-perception.ts` 的 `sparseWebArea`）                | 网页可访问性树还没建好时自动重读一次                                      | 永远不触发                                                  |

## 2. 约束（实测，2026-11-28，0.66.0）

1. **不能另外读一次窗口。** 同一会话对同一窗口读出新快照时，旧快照的全部 `element_token` 立即作废（`invalidated_snapshot_ids`）。代理如果私下多读一次，模型手里的令牌就会全部失效。所以只能**在模型自己的那次读取上加料**。
2. **`tree_format:"both"` 的代价可以忽略。** 在 Calculator 上，markdown 与 both 都是 60–80ms；返回从约 2.4KB 增加到约 14.6KB。增加的部分只在驱动和代理之间传输。
3. **元素数据只出现在 `structuredContent.elements`**，给模型看的文本里没有（经 MCP 实测确认）。
4. **但 CodeShell 自己的会话会把整个 `structuredContent` 原样发给模型**（`packages/core/src/tool-system/mcp-manager.ts:732`）。所以加料后**必须在转发前把 `elements` 删掉**，否则每次读取模型要多读约 12KB。
5. **只返回变化部分的读取**（`since`，0.64 起官方推荐每次操作后都这样读）在 both 格式下，`elements` 里只有新增或变化的行；未变化的行沿用原来的 `[N]`，只是换成新的快照号。如果出现 `reindexed:` 行，就表示编号整体移位了。
6. `run_steps` 的 `observe` 也是一次 `get_window_state`（默认 `since:"latest"`），可以同样带上 `tree_format:"both"`，结果在 `observation.state` 里。
7. 元素的 `frame` 是**全局屏幕坐标**（`x/y/w/h`），同时带 `element_token`、`role`、`label`、`parent_index`，和现有 tracker 解析的字段一致。

## 3. 方案

### 3.1 代理改写请求（`cua-activity-proxy.ts` + `web-perception.ts`）

新增纯函数 `withGeometry(request)`，和现有的 `withReadBudget` 合并成一个请求改写步骤：

- `get_window_state`：只在调用方**没有指定** `tree_format`，并且没有设置 `full_output:true` / `include_accessibility_tree:false` 时，才加上 `tree_format:"both"`，同时把这个请求 id 记入 `stripElements`。
- `run_steps`：有 `observe` 对象，并且其中没有指定 `tree_format` 时，加上 `observe.tree_format:"both"`，同样记下 id。
- 调用方自己要了 `elements` 或 `both`，就原样转发，也不删字段，因为那是模型要的。

### 3.2 代理改写响应

在 `outgoing` 循环里，对于登记过的 id：

1. 先把完整响应交给 tracker（`tracker.finish` / 观察 geometry），以及 `sparseWebArea` 的判断。
2. 再删掉 `result.structuredContent.elements`（`run_steps` 删的是 `result.structuredContent.observation.state.elements`），然后重新序列化转发。
3. 记录表沿用现有 `remember()` 的上限，防止泄漏。

顺序很关键：现在的代码是**先写给模型、再交给 tracker**（`write(process.stdout)` 在 `tracker.finish` 前面）。新流程里先取出坐标，再写出删掉坐标的版本。tracker 拿到的是解析后的对象，和写出去的字节互不影响。

### 3.3 Tracker 支持"只返回变化部分"（`cua-activity.ts` 的 `observe()`）

现在的行为：每次读取都用返回的 `elements` 整体替换这个窗口的令牌表。在变化读取下，这会把没变的行全部清掉。

改成：

- `since_status !== "diff"`（完整读取）：整体替换，和现在一样。
- `since_status === "diff"`，并且 `since` 等于这个窗口当前记录的快照号：
  - 把上一份令牌表里每一行的编号 N **接到新快照号**上（`s<old>:N` → `s<new>:N`）；
  - 用返回的 `elements` 覆盖新增和变化的行；
  - 如果 `tree_diff` 中有以 `reindexed:` 开头的行，就丢掉接续的部分，只保留本次返回的行（宁可少，不要错）。这一行是驱动按固定格式生成的，不是给人看的说明文字，可以按前缀匹配；
  - 被删除的行不用单独处理：它的编号不会再被模型引用，残留的坐标在 15 秒（`GEOMETRY_TTL_MS`）后自然过期。
- `since` 和记录的快照号对不上（比如读取被别的会话插了一次）：按完整读取处理，只保留本次返回的行。

窗口坐标（`window_bounds`、截图尺寸）只在带截图的读取里出现，沿用现有逻辑，不改。

### 3.4 `run_steps` 的目标

- 一个批次只有一个活动事件。开始时取**第一个**带 `element_token` 的步骤，按令牌表算出目标，让 Mimi 先往那里走。
- 批次中途的移动交给现有的驱动光标采样跟随（`cua-native-cursor.ts`）。
- 用 `role`/`name` 指定目标的步骤（不带令牌），这次不在本地解析，留到后续。

### 3.5 顺带修复（可选，建议同一个 PR 做）

模型现在会把 Markdown 树读两遍：一遍在文本内容里，一遍在 `structuredContent.tree_markdown` 里。代理可以在转发时一并删掉 `structuredContent.tree_markdown`，前提是文本内容里已经有同样的树。每次读取大约能省一半上下文。需要先确认外部 Claude Code / Codex 会话只读文本内容，不依赖这个结构化字段。

## 4. 不做的事

- 不额外读取窗口（见约束 1）。
- 不改驱动的默认 `max_elements`（250）。节点上限是给模型省上下文的，坐标只在已经返回的节点范围内恢复。
- 不在本地解析 `role/name` 目标（见 3.4）。

## 5. 改动清单

| 文件                                                           | 改动                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `packages/desktop/src/main/computer-use/web-perception.ts`     | 新增 `withGeometry()`；`withReadBudget` 与它合并                                                 |
| `packages/desktop/src/main/computer-use/cua-activity-proxy.ts` | 记录要删除 `elements` 的请求 id；响应先交给 tracker，再删字段写出；`run_steps` 的 observe 也纳入 |
| `packages/desktop/src/main/computer-use/cua-activity.ts`       | `observe()` 支持变化读取的令牌接续和 `reindexed` 丢弃；`run_steps` 取第一个带令牌的步骤当目标    |
| 对应 `*.test.ts`                                               | 见第 6 节                                                                                        |

预计改动在 200 行以内，不影响 IPC 和公共导出。

## 6. 测试

单元测试（`bun test ./packages/desktop/src/main/computer-use/`）：

1. 请求改写：默认读取加上 both；调用方指定了 `tree_format`、`full_output`、只要截图三种情况都不改；`run_steps` 的 observe 加上 both；没有 observe 的批次不改。
2. 响应改写：登记过的 id 删除 `elements` 后写出（包括 `run_steps` 的嵌套路径）；没登记的原样字节转发；删字段后 tracker 仍拿到了坐标。
3. Tracker：
   - 完整读取后用变化读取接续令牌，用新快照号的令牌能算出目标；
   - 带 `reindexed:` 时丢掉接续部分；
   - `since` 不匹配时按完整读取处理；
   - 变化行覆盖旧坐标。
4. `sparseWebArea` 在 both 响应下重新生效（复用现有用例，输入改成 both 的响应形状）。
5. 现有 217 个电脑操作测试全部通过。

真机冒烟测试（本机临时驱动 + Calculator，只读，加一次后台点击）：

- 通过代理 `get_window_state`：模型侧没有 `elements`，tracker 能把 `s…:5` 解析成屏幕坐标；
- 点一下后做变化读取：用新快照号的令牌，仍能解析出坐标；
- `run_steps` 带 `observe:{}`：模型侧没有 `elements`，活动事件带有第一个步骤的目标。

装机验收：放到驱动升级 PR 的装机验收里一起做，看 Mimi 是否会在点击前先走到按钮旁边，而且不挡住按钮。

## 7. 风险

| 风险                                                           | 应对                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 驱动以后改了 both 或变化读取的格式                             | 解析失败时退回到现在的行为（不提供目标），不影响模型侧；升级驱动时用 Calculator 冒烟测试再验一次 |
| 删字段需要重新序列化，大响应（带截图约 100KB）多一次 JSON 处理 | 现有代码已经对每个响应做 `JSON.parse`；重新序列化只发生在登记过的读取上，量级是毫秒              |
| 接续令牌后坐标过时（窗口移动过）                               | 沿用 15 秒有效期；窗口坐标变了会有新的完整读取覆盖                                               |

## 8. 实现记录（2026-11-28）

与第 3 节相比，实现时调整了以下几点：

1. **操作后先把坐标暂存，再接续。** tracker 原本在每次操作后清空全部坐标（`finish()`）。现在清空前把带快照号的窗口移到 `carried`；下一次"只读变化部分"的读取，如果 `since` 正好是那个快照，就从 `carried` 接续。滚动、拖动，以及含这两种步骤的 `run_steps`，不接续，因为没变的行位置也会移动。批次读取（`run_steps` 的 observation）在清空之后再记录。
2. **元素令牌动作在开始时就给出目标。** 原规则只有 `set_value` 会这样做（`targetSource:"element"`）。现在所有用令牌定位的动作都这样做：0.66 会拒绝已作废的令牌，所以令牌对应的坐标就是动作实际落点。Mimi 在动作开始时就从上一个位置出发，之后光标位置传来再校正（实测光标位置要在开始后 400~500ms 才出现，而且只是目的地，没有中间轨迹）。用截图像素点击的，仍然等光标位置。
3. **`run_steps`**：用第一个带令牌的步骤作为目标。
4. **去掉重复的树**（3.5）：只对 CodeShell 自己的会话做，按是否设置了 `PINNED_SESSION_ENV` 来区分；外部 CLI 会话保持原样。只有文本里**确实包含**同样内容时才删 `tree_markdown` / `tree_diff`。
5. **网页空树重读**：变化读取不再触发，因为它只列出变化的行，子节点数量少说明不了页面是空的。

验证：电脑操作相关测试 226 个全部通过，desktop 类型检查通过。真实 0.66 驱动经代理的冒烟测试：CodeShell 会话的默认读取，模型侧没有 `elements` 和重复的树（2717 字节），外部会话 4627 字节；调用方自己指定 `tree_format:"elements"` 时原样保留。
