# 电脑操作体验技术方案：流畅、可见、会让路

日期：2026-11-29（v2，取代 2026-11-28 草稿）· 分支：`feat/cua-driver-0.66` · 状态：待评审

相关：
- `2026-11-28-cua-element-geometry-design.md`：元素坐标恢复（已实现）
- 效果演示：`packages/desktop/scripts/companion-workstate-demo/`（离屏渲染，产物 `out/mimi-motion-test/workstate-demo.mp4`）

## 0. 已确定的产品决定

| # | 决定 | 来源 |
|---|---|---|
| D1 | **只显示角色，不显示驱动的箭头光标**。角色就是光标，自己移动到目标 | 2026-11-28 |
| D2 | 操作现场要有**交互状态**：窗口描边、状态胶囊、目标锁定、输入框聚焦、点击水波纹等 | 2026-11-28，演示已认可 |
| D3 | 目标窗口被挡住、最小化或在别的桌面时，**不在别的窗口上画任何东西**，转为后台模式（工作卡片） | 2026-11-28 |
| D4 | **你在目标窗口里操作时，Mimi 暂停**；你停手后自动继续 | 2026-11-29 |
| D5 | 动画更丰富，并且是**组合式**的：一批小的动画元素按情境挑选、叠加，而不是每种操作一段固定动画 | 2026-11-29 |
| D6 | 演示和测试**不能影响用户正常使用**（不抢焦点、不碰鼠标键盘、不弹窗） | 2026-11-28 |

## 1. 目标

1. **做得快**：模型往返少，单步执行和读取快。
2. **看着顺**：每次操作都是一段连续的演出：**出发 → 到达 → 执行 → 衔接 → 收尾**。没有瞬移、躺下又坐起、无故闪没、动作截断。
3. **看得懂**：扫一眼就知道 Mimi 在哪个窗口、哪个控件、做什么、第几步、是不是在等我。
4. **会让路**：不挡用户的视线，不在用户的窗口上乱画，用户一动手就暂停。

## 2. 现状（实测，2026-11-28）

| 项目 | 实测 |
|---|---|
| 驱动给出光标目的地 | 动作开始后 400–500ms，只有目的地，没有中间轨迹 |
| 一次点击总耗时 | 约 950ms；关掉驱动光标动画约快 350ms |
| 旧驱动 `type_text` 回退敲字 | 每字 30ms（0.66 已改为批量发送） |
| 读窗口 | 0.66 比 0.34 快约一半、小约 40%；去重后再小约 41% |
| 角色起步 | 旧：约 465ms；元素目标提前后：约 15ms |
| 截图隐藏 | 每次截图都 hide/show 角色窗口；**实测驱动截单个窗口时，角色和叠加层本来就截不进去**（0 像素 vs 屏幕截图 953 像素） |
| 窗口列表查询 `list_windows` | 常驻连接，23 个窗口：中位数 16ms，p95 34ms |
| 渲染 | 120Hz，帧间隔中位数 8.3ms，不是瓶颈 |
| 目标窗口被挡住时 | **角色仍飞到原屏幕坐标，落在用户的前台窗口上**（现有 `obstructed` 只表示找不到空位） |

## 3. 总体架构

```
模型 ─tools/call─▶ 代理（cua-activity-proxy）
                   ├─ 输入闸门：放行 / 拒绝 / **暂缓**（D4）
                   ├─ 请求改写：元素坐标、去重（已实现）
                   ├─ 意图生成：MotionIntent（目标、控件、窗口、动作类别）
                   └─ 截图分类：窗口截图不隐藏，桌面截图隐藏
                        │ 活动通道
                        ▼
主进程宿主（mimi-companion-host）
                   ├─ 窗口跟踪器：可见 / 移动 / 被挡 / 关闭；前台窗口
                   ├─ 坐标换算：全局 → 叠加层局部（多显示器）
                   └─ 闸门状态：你在目标窗口里操作 → 暂缓该目标
                        │ IPC（状态 + 意图）
                        ▼
渲染层（叠加层窗口，鼠标穿透）
                   ├─ 导演 Director：段落与节拍（唯一的演出时间线）
                   ├─ 组合器 Composer：按规则从元素库挑选、排期
                   └─ 合成器 Compositor：每帧叠加 → 角色层 + 交互状态层
```

原则：**代理和宿主只描述"发生了什么"；导演决定"处于哪个段落"；组合器按规则从元素库里挑选"怎么演"**。元素和规则都是数据，放在角色的 MotionProfile 里。

## 4. 信号层（代理 → 宿主）

### 4.1 MotionIntent

```ts
interface MotionIntent {
  id: string;
  session?: string;
  kind: "oneshot" | "sustained";          // 点击/按键 | 打字/滚动/拖动
  action: "click" | "type" | "key" | "scroll" | "drag" | "observe" | "working";
  target?: { x: number; y: number };     // 动作开始时就知道的落点（全局坐标）
  targetSource: "element" | "pixel" | "cursor";
  surface?: { kind: ElementKind; frame: Rect }; // 控件类别与边框
  window?: { pid: number; windowId: number; frame?: Rect };
  scroll?: { direction: "up" | "down" | "left" | "right" };
  drag?: { from: Point; to: Point };
  keys?: string[];                       // 只含修饰键和功能键名称
  batch?: { index: number; total: number };
  step: number;                          // 本任务第几步（胶囊显示）
}
```

- **元素令牌**：已实现，动作开始即有目标和控件边框。
- **像素坐标**：点击参数里的 `capture_id`（截图编号）与 tracker 记录的截图编号一致时，按截图几何换算成全局坐标，作为开始目标；不一致就等光标校正。
- **批量执行 `run_steps`**：开始时展开成多个意图（能算出位置的先算好），执行中按光标目的地变化依次推进；批次结束时，未执行的意图全部结束。
- **光标校正**：改为一条常驻连接、约 40ms 采样一次，只在目的地变化时发更新；驱动关掉箭头后拿不到也没关系。
- **新增事件**：
  - `refused`：被闸门拒绝或暂缓，附原因；
  - `held` / `released`：暂缓开始 / 结束（D4）；
  - `failed`：沿用结束事件里的失败标记，用于"步骤失败"效果。
- **不含内容**：不传输入的文字、截图和控件文本，只传矩形、类别和计数。
- **步骤计数**：按会话累计输入类操作，读取类操作不计。

### 4.2 只显示角色（D1）
- 驱动以 `serve --no-overlay` 启动（在 Swift 辅助程序的启动参数里加上）。
- 角色移动时长完全由 MotionProfile 决定，不再和驱动同步。
- 需验证：关掉箭头后驱动是否仍报告光标目的地（只影响校正，不影响主流程）。

### 4.3 截图按需隐藏
- 单窗口截图（`get_window_state`，以及验证后确认为窗口范围的 `zoom` / `verify_state`）：**不隐藏**。
- 桌面截图（`get_desktop_state`、`scope:"desktop"`）和无法判断范围的调用：隐藏。
- 隐藏方式改为渲染层整体透明度设为 0，并等一帧确认已经画出来；不再 hide/show 窗口。

## 5. 宿主层

### 5.1 窗口跟踪器 `companion-window-tracker.ts`（新）
- 只在任务进行中运行，每 200ms 通过驱动侧路连接调用一次 `list_windows`（只读）。
- 对每个目标窗口给出状态：

| 状态 | 判断 | 交给渲染层 |
|---|---|---|
| visible | 在屏上、在当前桌面，目标区域未被更高层级的窗口覆盖 | 局部坐标的窗口框、控件框 |
| moved | 仍可见，位置或大小变了 | 新框；控件框按相对位置平移或缩放 |
| hidden | 目标区域被覆盖，或最小化、隐藏、在别的桌面 | 只给"看不见"+应用名 |
| closed | 列表里找不到 | 只给"已关闭" |

- 同时给出**前台窗口**（层级最高的普通窗口），供 5.2 判断用户在不在目标窗口里。
- 只上报状态变化，不是每 200ms 推一次。

### 5.2 你在目标窗口里操作就暂停（D4）

**判断**：同时满足以下两条，就认为"用户正在目标窗口里操作"：
1. 用户 2 秒内有键盘或鼠标输入（沿用 `UserActivityMonitor`，它已经排除了 Mimi 自己的前台输入）；
2. 当前前台窗口就是某个正在操作的目标窗口（同一 pid + window_id）。

**行为**：
- 指向该窗口的**所有输入**（包括后台输入）都**暂缓**：代理先不转发，等待；
  - 用户停手 2 秒后自动放行，模型那边完全感觉不到被拦过，不会出现"被拒绝 → 重试"的往返；
  - 最长暂缓 120 秒，超时后才以拒绝返回，并提示模型"用户仍在操作该窗口，请稍后或询问用户"；
  - 读取类调用（读窗口、列窗口）不暂缓。
- 指向**其他窗口**的输入不受影响（用户没在碰那个窗口）。
- 停止快捷键、取消任务仍然立即生效。

**闸门数据**：`InputGateState` 增加
```ts
heldTargets: Array<{ pid: number; windowId: number; since: number }>;
```
`gateDecision` 新增结果 `{ allow: false, hold: true, reason: "user-in-target" }`，代理遇到 `hold` 时等待闸门状态变化，而不是立刻返回拒绝。

**界面**：描边变琥珀色并轻轻呼吸，胶囊显示"你在操作，我先等等"，角色退到窗口边上，半透明（见 7.4）。

## 6. 渲染层：导演、组合与运动

### 6.1 导演 `companion-director.ts`（新，纯逻辑，可单测）
输入：意图流、可见性状态、闸门状态、任务结果、时钟。输出：**段落和节拍**（例如"travel 段，距离 420px，向右，目标是按钮；节拍 takeoff / apex / land"）。导演只决定"现在处于什么段落"，具体用哪些动画元素由组合器（6.2）决定。

```
travel（移动）→ perform（执行：一次性 / 持续）→ ready（待命）→ 下一个 travel …
任务结束 → finale（完成 / 失败 / 取消）→ rest（空闲）
旁路：hold（等你）、background（后台模式）、capture（桌面截图时透明）
```

规则：
1. 一次性动作在**到达时**开始，不在出发时播放。
2. 同一任务内不进入 rest；两步之间是 ready，超过 `readyTimeoutMs`（3 秒）才进入 rest。
3. 新意图从**当前实际位置**出发，重新规划时保持速度连续。
4. 进入 hidden → background：控件级效果立即撤掉，角色飞向停靠位；回到 visible 时反向。
5. 进入 hold：当前段冻结在原地，播放等待表演；released 后从冻结点继续。
6. 控件级效果的寿命 = 对应操作时长 + 最多 400ms；窗口级效果贯穿整个任务。
7. 所有时长读自 MotionProfile。

### 6.2 动画组合系统（D5：组合，而不是固定的一段）

动画不是"每种操作一段写死的动画"，而是由**一批小的动画元素**在运行时按情境**挑选、排期、叠加**出来的。同一个"点按钮"，动作类型由情境决定（一定是"按下"类），具体是踢、踩还是指，在等效动作里随机挑，每次略有不同。

整体分三层：

```
导演 Director（6.1）  ──▶  段落 + 节拍          "现在是 travel 段，距离 420px，向右；目标是按钮"
        │
组合器 Composer       ──▶  选出若干元素，排到各轨道  "路径=弧线飞行；起跳压扁；飞行残影；落地烟尘；到达后踢+冲击星+『咚!』"
        │
合成器 Compositor     ──▶  每帧把各轨道的结果叠加成最终画面（rAF）
```

#### 6.2.1 元素（Atom）

元素是最小的动画单位。**代码只提供少数几种元素类型（引擎）**，具体的元素实例用数据定义，放在角色包里，以后可以在设置页编辑，新增元素不用改代码。

| 元素类型 | 作用 | 参数 | 示例实例 |
|---|---|---|---|
| `path` 路径 | 角色从 A 到 B 的轨迹 | 曲线（直线 / 弧线 / 跳跃 / 冲刺 / 漂浮）、时长公式、弧高、过冲 | `arc-fly`、`hop`、`dash`、`float`、`sneak` |
| `pose` 姿势 | 身体主姿势（替换式，同一时刻只有一个） | 姿势名、最短保持时长、朝向规则 | `kick`、`stomp`、`point`、`sit-ledge`、`look`、`cheer` |
| `modifier` 变形 | 叠加在姿势上的位移 / 缩放 / 旋转关键帧 | 关键帧、时长、是否循环、强度 | `squash`、`stretch`、`bob`、`tilt`、`shake`、`breathe`、`type-nod`、`spin` |
| `emitter` 粒子 | 从某个锚点发射粒子 | 粒子形状、数量、速度、寿命、发射锚点 | `keycaps`、`notes`、`dust`、`sparks`、`confetti`、`trail-ghost`、`rain` |
| `fx` 角色特效 | 角色身上的单个装饰 | 形状、位置、时长 | `impact-star`、`thought-dots`、`exclaim`、`sweat-drop`、`cloud` |
| `sfx` 拟声字 | 漫画式的字 | 文案池、位置、样式 | `咚!`、`啪!`、`这里!`、`搞定!`（由规则指定，或用姿势自带的字） |
| `overlay` 状态效果 | 交互状态层上的一个效果 | 锚点（窗口 / 控件 / 落点）、时长 | `outline`、`lock-on`、`ripple`、`press`、`focus-glow`、`shimmer`、`scan`、`scroll-trail`、`drag-path`、`keycap-chip`、`check`、`sweep` |

每个元素都声明：
- **轨道**：`locomotion`（位置）、`body`（姿势）、`modifier`（可以多个叠加）、`fx`、`overlay`；
- **时长**：固定、按距离计算、跟随所在段落，或者循环；
- **挂载点**：挂在哪个节拍上（见 6.2.3）；
- **打断策略**：被新意图打断时是 `finish`（播完，如粒子、拟声字）、`fade`（120ms 淡出，如变形）还是 `cut`（立即停，如锁定框）；
- **强度等级**：轻 / 标准 / 丰富，设置里的动画强度会过滤掉高于当前档位的元素。

#### 6.2.2 组合规则（Rule）

组合器按**规则表**为每个段落算出要用的元素。**组合由本地代码按规则计算，不使用任何模型**。规则决定"该做什么类型的动作"（情境 → 动作），这部分是确定的；只有当几个元素**都能胜任同一件事**时，才从中**随机挑一个**（见下面的 `oneOf`），让同类动作每次看起来不完全一样。

规则是数据，形式是"条件 → 元素"，按顺序匹配，**第一条满足条件的规则生效**（同一段落可以写多条，越具体的放越前面）：

```jsonc
// 移动：按距离决定路径
{ "segment": "travel", "when": { "distance": [0, 160] },
  "use": [{ "oneOf": ["hop", "float"] }, "squash@takeoff", "dust@land"] },
{ "segment": "travel", "when": { "distance": [160, 900], "crossWindow": true },
  "use": ["dash", "squash@takeoff", "trail-ghost@during", "dust@land"] },
{ "segment": "travel", "when": { "distance": [160, 900] },
  "use": [{ "oneOf": [["arc-fly", 3], ["dash", 1]] }, "squash@takeoff", "stretch@apex",
          "trail-ghost@during", "dust@land", { "maybe": ["spin@apex", 0.15] }] },

// 点击：按控件类别决定姿势；连点同一区域时升级
{ "segment": "perform", "action": "click", "when": { "element": "button", "repeat": [3, 99] },
  "use": ["stomp", "impact-star@contact", "sparks@contact", "sfx:啪!@contact", "ripple@contact", "press@contact"] },
{ "segment": "perform", "action": "click", "when": { "element": "button" },
  "use": [{ "oneOf": ["kick", "stomp", "point"] }, "impact-star@contact",
          { "oneOf": ["sfx:咚!", "sfx:啪!", "sfx:嘿!"] }, "ripple@contact", "press@contact"] },
{ "segment": "perform", "action": "click", "when": { "element": ["link", "list"] },
  "use": ["point", "sfx:这里!@contact", "ripple@contact"] },

// 输入：长文本时多一个音符
{ "segment": "perform", "action": "type", "when": { "durationMs": [3000, null] },
  "use": ["sit-ledge", "type-nod@during", "keycaps@during", "notes@every:2000", "focus-glow@during", "shimmer@during"] },
{ "segment": "perform", "action": "type",
  "use": ["sit-ledge", "type-nod@during", { "oneOf": ["keycaps", "notes"] }, "focus-glow@during", "shimmer@during"] }
```

`@` 后面是挂载的节拍（6.2.3）；`@every:2000` 表示在持续段里每 2 秒触发一次。

两种随机写法：
- `{ "oneOf": [...] }`：**等效候选里随机挑一个**，可以带权重（`["arc-fly", 3]` 表示 3 倍机会）。只把"都能表达这件事"的元素放进同一组，例如点按钮的踢 / 踩 / 指都表示"按下"；
- `{ "maybe": [元素, 概率] }`：**偶尔加一点点缀**，例如 15% 的机会在弧顶转一圈。

规则本身仍然决定动作的类型（点按钮一定是"按下"类，打字一定坐下打字），所以随机只影响"同类动作里挑哪一个"，不会出现不合情境的动作。

可用的条件特征（全部来自意图和状态，不含界面内容）：

- 段落和动作类别、控件类别（按钮 / 链接 / 输入框 / 列表…）；
- 距离、方向、是否跨越窗口、目标是否在角色视线反方向；
- 本任务第几步、同一控件或附近区域连续第几次（`repeat`）、持续动作预计时长（`durationMs`，打字按字数估算）；
- 当前可见性（可见 / 后台）、是否刚从暂停恢复；
- 动画强度设置、系统"减少动态效果"。

计算方式：
1. 按顺序找第一条条件满足的规则；
2. 去掉强度高于当前档位的元素（"轻"档自动只剩必要元素）；
3. 互斥：同一时刻只有一个 `pose`，同类 `overlay` 不叠加；`modifier` 可以多个叠加，总强度有上限；
4. 没有任何规则匹配时，用通用默认规则兜底（保证每个情境都有姿势）；
5. `oneOf` / `maybe` 的随机：
   - **防重复**：同一组候选里，上一次刚用过的，这次权重减半，避免连续两次完全一样；
   - **可复现**：随机数以"任务编号 + 步骤 + 规则编号"为种子。真实使用时任务编号每次不同，所以每次看起来不一样；测试里固定任务编号，结果就固定，方便验收；
   - **始终开启**：随机变化是默认行为，不提供开关（用户决定，2026-11-30）。测试通过固定种子得到确定结果。

#### 6.2.3 节拍（Beat）

导演在每个段落里给出时间节拍，元素挂在节拍上，而不是写死毫秒数：

| 段落 | 节拍 |
|---|---|
| travel | `takeoff`（出发）、`apex`（弧顶）、`land`（落地）、`during`（全程） |
| perform（一次性） | `arrive`、`contact`（接触：姿势的接触点碰到目标）、`release` |
| perform（持续） | `arrive`、`during`、`end` |
| ready / hold / background | `enter`、`idle-tick`（每隔几秒一次，用来安排探头、眨眼一类的小动作）、`exit` |
| finale | `enter`、`peak`、`exit` |

例如"落地烟尘挂在 `land` 上"，路径时长改了，烟尘自动跟着落地时刻走。

#### 6.2.4 合成器（Compositor）

- 一个 `requestAnimationFrame` 循环，每帧计算：
  - `locomotion`：路径求位置和速度；
  - `body`：当前姿势；
  - `modifier`：所有活跃变形按"位移相加、缩放相乘、旋转相加"叠加，乘上各自的淡入淡出权重；
  - 结果写成**一个** `transform` 写到角色根节点、**一个**写到姿势图片上。
- 不再给同一个元素挂多个 CSS 动画（它们会争抢同一个 `transform`，这是现在 CSS 写法难以组合的根本原因）。
- 粒子和状态效果各自独立节点，只用 `transform` / `opacity`；同屏粒子总数上限 24，超了就丢弃最旧的。
- 被新意图打断时，按各元素的打断策略收尾；路径从当前位置和速度重新规划（6.3）。

#### 6.2.5 MotionProfile（角色包里的数据）

```ts
interface MotionProfile {
  personality: { exaggeration: number };  // 0..1，统一缩放变形和粒子的幅度
  timing: { travelMinMs: number; travelMaxMs: number; msPerPoint: number;
            performMs: number; tailMs: number; readyTimeoutMs: number;
            finaleMs: { complete: number; error: number; cancelled: number } };
  accent: string;                         // 状态层主题色
  atoms: Record<string, AtomSpec>;        // 本角色可用的元素实例
  rules: RuleSpec[];                      // 组合规则
}
```

- 有一份**通用默认**（所有角色共享的元素和规则），角色包只需写差异，比如 Maki 把"点按钮"改成 `kick`、空闲时加上 `tomato`。
- 校验：加载时检查引用的元素都存在、参数在安全范围内（时长、粒子数、强度）。读不懂的规则跳过并记录，不让整个角色失效。

### 6.3 运动引擎
- `path` 元素的求值：直线和缓入缓出、二次弧线、跳跃（抛物线）、冲刺（快起慢停加残影）、漂浮（加正弦微抖）。
- 中途换目标：以当前位置和速度为起点，用三次 Hermite 曲线重新规划，速度连续。
- 精灵图角色的走路帧按移动进度推进，不按固定时间。
- 系统开启"减少动态效果"：只保留 `pose` 和静态 `overlay`，路径直接到位。

## 7. 元素库（首批）

以下是首批要提供的元素实例和默认组合，"已演示"表示演示视频里已有对应效果。

| 类型 | 首批实例 |
|---|---|
| path | `arc-fly`（已演示）、`hop`、`dash`、`float`、`sneak`（等你时贴边慢移） |
| pose | Maki 现有 16 个姿势全部可用；默认角色用精灵图动作行 |
| modifier | `squash`、`stretch`、`bob`、`tilt`、`shake`、`breathe`（已有）、`type-nod`（已演示）、`spin`、`lean-into-move`、`peek` |
| emitter | `keycaps`（已演示）、`notes`、`dust`、`sparks`、`confetti`、`trail-ghost`、`rain` |
| fx | `impact-star`、`thought-dots`、`exclaim`、`sweat-drop`、`cloud` |
| sfx | 姿势自带的字（已演示）+ 每类动作 2–3 个备选 |
| overlay | `outline`（含呼吸）、`pill`（含步数翻动）、`lock-on`（含四角）、`ripple`、`press`、`focus-glow`、`shimmer`、`confirm`、`scan`、`scroll-trail`、`drag-path`、`keycap-chip`、`shake-red`、`check`、`sweep`、`pill-to-card` |

默认组合规则覆盖的情境：移动（按距离分短 / 中 / 长）、点击（按控件类别）、输入、按键、滚动、拖动、读界面、两步之间、等你（初期 / 等久了 / 恢复）、后台模式（进入 / 持续 / 回来）、完成 / 失败 / 取消、空闲。

## 8. 可见性与锚定（D3）

- 角色和所有高亮都**锚定在目标窗口上**（窗口编号 + 相对位置），由宿主根据跟踪器的最新窗口框换算成局部坐标。
- 只有 visible 状态才在窗口上作画；hidden / closed 状态一律进入后台模式。
- 后台模式的停靠位：默认右下角，用户拖动过就用用户放的位置；卡片上的"切过去看看"只在用户点击时才切换窗口。
- 用户在同一窗口里自己翻页：控件级效果寿命有限（6.1 规则 6）；检测到用户在目标窗口操作时，进入 5.2 的暂停，控件级效果立即撤掉，只保留窗口描边。

## 9. 设置项

"电脑操控"设置页新增：
- **显示操作高亮**：开 / 关，默认开。
- **动画强度**：轻 / 标准 / 丰富，默认标准。轻 = 只有窗口描边、输入框聚焦和角色移动；标准 = 状态效果和角色执行动作；丰富 = 再加残影、彩纸、思考泡泡等装饰。强度通过过滤元素的强度等级实现（6.2.1），不需要单独写三套动画。
- **你操作目标窗口时暂停**：开 / 关，默认开。
- P3 再加 MotionProfile 编辑和实时预览。

## 10. 代码组织

| 位置 | 改动 |
|---|---|
| `main/computer-use/motion-intent.ts`（新） | MotionIntent 类型、生成和展开（从代理里拆出，纯函数） |
| `main/computer-use/cua-activity-proxy.ts` | 接入意图生成、截图分类、暂缓等待（`hold`） |
| `main/computer-use/input-gate*.ts` | `heldTargets`、`hold` 决策、拒绝和暂缓事件 |
| `main/computer-use/companion-window-tracker.ts`（新） | 窗口跟踪、可见性、前台窗口 |
| `main/computer-use/mimi-companion-host.ts` | 换算坐标、转发意图和可见性；去掉 dwell 计时（这个文件约 900 行，搬出部分逻辑后不能变大） |
| `main/computer-use/companion-choreographer.ts` | 职责收缩为转发；计时逻辑移到渲染层导演 |
| `renderer/pet/live2d/companion-director.ts`（新） | 演出时间线（纯逻辑） |
| `renderer/pet/live2d/companion-composer.ts`（新） | 组合规则求值：按顺序匹配、强度过滤、互斥与兜底；`oneOf` / `maybe` 的带种子随机与防重复（纯逻辑） |
| `renderer/pet/live2d/companion-compositor.ts`（新） | rAF 合成：路径、姿势、变形叠加，粒子与状态效果调度 |
| `renderer/pet/live2d/atoms/`（新） | 各元素类型的引擎：path、modifier、emitter、fx、overlay |
| `renderer/pet/live2d/companion-motion.ts`（新） | 路径求值与重规划 |
| `renderer/pet/live2d/WorkStateLayer.tsx`（新） | 交互状态层 |
| `renderer/pet/live2d/CharacterFx.tsx`（新） | 残影、烟尘、冲击星、彩纸、泡泡等角色特效 |
| `renderer/pet/live2d/MimiCompanionWindow.tsx` | 拆成视图组件，移动和计时逻辑交给导演（现约 700 行，目标 ≤ 400 行） |
| `renderer/pet/live2d/motion-profile.ts`（新）+ 角色包 | 通用默认元素与规则、MotionProfile 校验；角色包只写差异 |
| `shared/mimi-companion.ts` | 状态里加上窗口框、控件框、可见性、暂停 / 后台标志（全部为局部坐标、不含内容） |

测试：测试分片已经满了，新测试**并入现有测试文件**（`cua-activity-proxy.test.ts`、`input-gate.test.ts`、`companion-choreographer.test.ts`、`companion-animation.test.ts` 等），不新建测试文件。

## 11. 验收指标

| 指标 | 目标 |
|---|---|
| 已知目标：动作开始到角色起步 | ≤ 50ms |
| 角色在动作落下（点击、开始输入）前到达 | 100% |
| 同一任务内两步之间出现 rest 姿势 | 0 次 |
| 移动中帧间隔 | p95 ≤ 1.5 个刷新周期；速度无突变 |
| 单窗口截图触发隐藏 | 0 次 |
| 打字期间动效中断 | 0 次 |
| 收尾保持时长 | = finaleMs ± 50ms |
| 控件高亮出现 | 动作开始后 ≤ 50ms，与控件边框偏差 ≤ 2px |
| 驱动窗口截图里出现叠加层像素 | 0 |
| 目标窗口被挡住后高亮撤走 | ≤ 300ms；**画在非目标窗口上 0 次** |
| 目标窗口移动后重新贴合 | ≤ 300ms |
| 你在目标窗口里操作 → 暂缓生效 | ≤ 300ms；暂缓期间**指向该窗口的输入 0 次送达** |
| 你停手后自动继续 | 2s ± 300ms |
| 暂缓期间模型收到拒绝 | 0 次（120 秒内） |
| 指向其他窗口的后台输入在你操作时 | 不受影响 |

## 12. 测试工具

- **单元测试**：导演时间线规则；组合器的规则匹配顺序、条件边界、强度过滤、互斥、兜底；`oneOf` 只从等效组里选、权重分布（大量抽样）、防重复、固定种子可复现；合成器的变形叠加与打断策略；运动重规划的速度连续性；意图生成与展开；闸门暂缓与放行；窗口跟踪器状态判断（用假的 `list_windows` 数据）。
- **组合覆盖检查**：枚举所有情境 × 控件类别 × 强度档位，确认每种组合都至少选得出一个合法的 `pose`，并且不会超过粒子上限。
- **效果演示**（已有，收进仓库）：`scripts/companion-workstate-demo/`，离屏渲染出视频，用来评审视觉效果。P2 起演示改为直接调用组合引擎（同一套代码），新增元素和规则先在演示里定稿，再进角色包。
- **性能基准** `scripts/bench-companion-motion.ts`（新）：起真实宿主和演示表单窗口，按剧本发意图，逐帧采样，输出第 11 节各项指标。默认离屏或使用不抢焦点的窗口；需要真实驱动的部分（Calculator / TextEdit）只手动运行，不进 CI。

## 13. 实施阶段

| 阶段 | 内容 | 验收 | 规模 |
|---|---|---|---|
| **P0（已完成，本分支）** | 驱动 0.66、关闭上报、批量执行闸门、元素坐标与去重；移动时长、操作间待命、打字动效、完成保持的初步改动；效果演示 | 267 个测试通过；录屏 | — |
| **P1 信号与让路** | MotionIntent（元素 / 像素 / 批量）、截图按需隐藏（透明度）、`--no-overlay`、窗口跟踪器、**目标窗口暂停（D4）**、拒绝 / 暂缓事件 | 第 11 节：起步、截图、暂缓三组指标 | 约 600 行 |
| **P2 组合引擎与基础元素** | 导演、组合器、合成器、元素引擎（五种类型）、MotionProfile 校验、主进程 dwell 移除；首批元素中已演示的部分 + `squash` / `dust` / `hop` / `impact-star`；默认组合规则覆盖全部情境；可见性锚定 | 第 11 节全部；固定种子跑两次组合完全一致；换任务编号后同类动作出现不同候选；换情境组合按规则变化 | 约 1500 行 |
| **P3 丰富元素与可编辑** | 首批元素库其余部分（残影、彩纸、乌云、泡泡、胶囊 ↔ 卡片变形、拖动路径、步数翻动等）——只加数据和少量引擎参数；设置项（高亮开关、动画强度、暂停开关）；MotionProfile / 规则编辑与实时预览 | 演示与产品一致；设置可用 | 约 600 行 |

P0 的零散改动方向与本方案一致，P2 改为从 MotionProfile 读取，不回退。

**提交建议**：先把 P0（驱动升级、元素坐标与去重、动画初步改动）提交并开 PR；P1 / P2 / P3 各自独立分支、独立 PR。

## 14. 风险与待验证

| 项目 | 验证 / 应对 |
|---|---|
| `--no-overlay` 后驱动是否仍报告光标目的地 | P1 实测；不报告也不影响主流程 |
| 窗口范围的 `zoom`、`verify_state` 截图是否包含叠加层 | P1 用像素比对实测；包含就归为"需要隐藏" |
| 像素坐标换算在多显示器、不同缩放比例下的准确性 | 复用 Mimi 三屏验收流程 |
| 暂缓期间代理是串行的，后续调用也会排队 | 符合预期（模型本来就在等这一步）；120 秒上限防止卡死 |
| "前台窗口是目标窗口"的判断在全屏应用、多桌面下是否可靠 | P1 用 `list_windows` 的 `on_current_space` 和层级实测几种情况 |
| 去掉主进程 dwell 后，手机端或其他读取宿主状态的地方是否依赖它 | P2 前搜一遍状态使用方 |
| 动画增多后的性能 | 只用 transform / opacity；粒子上限 24；每帧只写两个 transform；基准里加 CPU 占用（目标：任务进行中渲染进程 CPU ≤ 15%） |
| 随机让人觉得乱 | 随机只在 `oneOf` 等效组内发生，动作类型由规则固定；有防重复；需要调整时改角色包里的候选和权重 |
| 角色包里的规则写错导致角色异常 | 加载时校验；坏规则跳过并记录；组合覆盖检查保证每个情境都有合法姿势 |
| 用户共享屏幕或录屏时，高亮会被别人看到 | 设置里可以关闭或调为"轻"；胶囊和卡片不含任何界面内容 |
| 外部 Claude Code / Codex 会话拿不到会话谱系 | 意图和暂缓只依赖请求本身和窗口，不依赖会话类型 |
