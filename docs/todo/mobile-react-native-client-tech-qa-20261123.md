# CodeShell 手机 App 技术问答（React Native 方案）

> 日期：2026-11-23
> 基线：`release/0.11.0-rc.3` @ `d530145ca`
> 状态：本文记录选型时的调研。React Native 客户端已随 #451 合入，后续能力见路线图 MO-1 至 MO-7。文中行号以该基线为准，改代码前先 `git diff` 核对。

---

## 一、选型

### Q1：最终推荐什么技术栈？

**React Native + TypeScript + Expo Development Build。** 聊天主界面用 RN 组件写，不用整页 WebView。Panel 以后按需局部用 WebView 承载。

不选双端原生（Swift + Kotlin），也不首期引入 Kotlin Multiplatform。

### Q2：为什么不是双端原生？原生不是更好看吗？

决定因素不在 UI，而在**协议与同步逻辑已经是 TypeScript 写好的**：

- `packages/web/src` 本身就是从 `packages/desktop src/mobile` 抽出来的手机端逻辑层。包说明写的是 "Zero Electron, zero preload-bridge globals, zero core runtime imports"（`packages/web/src/index.ts:1`）。
- 最难的部分（快照加增量合并、游标去重、断线恢复、审批重新同步、提交结果不确定时的核对）都在这里，并且有测试。

| 模块                                                                       | 行数    | 浏览器 API 使用次数     |
| -------------------------------------------------------------------------- | ------- | ----------------------- |
| `hooks/useRemoteApp.ts`（远控状态机，React hook）                          | 3451    | 4                       |
| `hooks/mobileOutputClient.ts`（输出恢复）                                  | 922     | 3（均为 `TextEncoder`） |
| `lib/` 整体（streamReducer / transcriptReplay / outputJournalRecovery 等） | 约 6000 | 多数为 0                |
| `hooks/useRemoteSocket.ts`（连接与重连）                                   | 467     | 16                      |

用原生，这约 1 万行逻辑要在 Swift 和 Kotlin 里各重写一遍，再保证三份实现行为一致。用 RN，主体可以直接依赖。

"不好看"的风险靠交互设计和局部原生组件解决，而不是靠换语言：重新设计移动端界面，用原生导航栈，优先打磨键盘、滚动和文本选择。

### Q3：RN 什么情况下要下沉原生？

只在某个具体区域真机体验不达标时才下沉，比如超长消息列表的选区、复杂键盘联动、系统分享扩展、推送扩展。原生模块是 RN 的正常扩展方式，不需要推翻整个 App。

### Q4：为什么用 Expo Development Build，而不是 Expo Go 或裸 RN？

- Expo Go 不能装自定义原生模块，后面一定会用到（安全存储、推送、可能的局部原生组件）。
- Development Build 保留 Expo 的工具链（EAS 构建、配置插件、OTA 更新），同时允许自定义原生代码。
- 裸 RN 要自己维护 iOS/Android 工程配置，对一个人维护的项目来说收益不够。

---

## 二、代码复用

### Q5：哪些代码可以直接复用？

基本不碰浏览器 API、可以直接 import 的部分：

- `lib/streamReducer.ts`、`transcriptReplay.ts`、`outputJournalRecovery.ts`、`messageMappers.ts`、`riskClassify.ts`、`format.ts`、`pairing.ts`
- `hooks/remoteAppSync.ts`、`turnQueueState.ts`、`mobileHistoryReadQueue.ts`、`mobileHistoryRecoveryRequests.ts`
- 协议类型：`@cjhyy/code-shell-core` 的 `protocol/mobile-remote-types.ts`（只是类型，编译后擦除）
- i18n：`i18n/mobile.ts`、`translate.ts`

`TextEncoder`（`mobileOutputClient.ts:376`、`outputCoverage.ts:118`）和 `crypto.getRandomValues`（`deviceCredential.ts:16`）在 Hermes 里需要 polyfill 或确认引擎版本是否已内置，属于小改动。

### Q6：哪些必须改？

| 文件                           | 浏览器假设                                                                                                                                                                                                                           | RN 中的替代                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `lib/storage.ts`               | `localStorage`、`navigator.userAgent/platform`                                                                                                                                                                                       | 普通数据用 MMKV 或 AsyncStorage；设备密钥用 SecureStore（Keychain / Keystore）；设备描述用 `expo-device` |
| `hooks/useRemoteSocket.ts`     | **WS 地址取自 `window.location.origin`**（`:221`）；配对 token 从 URL query 读（`:251`）；用 `history.replaceState` 清 URL；只在 `https` 页面加载账号凭据（`:185`）；`visibilitychange/online/focus/pageshow` 触发重连（`:418-430`） | Host 地址改为显式传入；配对 token 来自扫码结果或 deep link；重连信号改用 `AppState` + NetInfo            |
| `lib/accountRelayBootstrap.ts` | 操作 DOM（`document.querySelector`）、`location.reload()`                                                                                                                                                                            | 这是网页的引导页逻辑，RN 里重写成一个界面流程，不复用                                                    |
| `lib/mobileAttachments.ts`     | 用 `canvas` 压缩图片（`:56`）                                                                                                                                                                                                        | 用 `expo-image-manipulator`                                                                              |
| `hooks/useRemoteApp.ts`        | `window.fetch.bind(window)`（`:2658`）                                                                                                                                                                                               | 换成全局 `fetch` 或注入                                                                                  |

`useRemoteSocket.ts` 的改动最大：它默认 **App 页面和 Host 同源**，原生 App 没有"页面 origin"这个概念。

### Q7：怎么复用？复制代码还是直接依赖？

**直接依赖，不复制。** 给 `@cjhyy/code-shell-web` 加一层平台适配接口，由宿主注入：

```ts
interface RemotePlatform {
  hostUrl: string; // 不再从 window.location 推导
  storage: KeyValueStore; // localStorage / MMKV
  secureStore: SecretStore; // 设备密钥
  lifecycle: { onResume(cb): Unsubscribe; onOnline(cb): Unsubscribe };
  fetch: typeof fetch;
  deviceDescription(): string;
  pairingTokenSource?: () => string | null;
}
```

Web 端和 Desktop 的手机页注入浏览器实现，行为不变；RN 注入移动端实现。这样协议修复会同时作用于 Web 和 App。

前提是改完之后 Web 和 Desktop 手机页的现有测试必须全部通过（`packages/web` 里有 `useRemoteSocket.test.tsx`、`useRemoteApp*.test.tsx` 等）。

### Q8：`useRemoteApp.ts` 3451 行，RN 里能直接用吗？

能用，它是标准 React hook，只依赖 `react`。但建议抽适配层时顺手拆分（连接、会话列表、历史恢复、审批、提交队列），否则移动端调试和渲染优化都困难。拆分是可选优化，不是 App 能跑起来的前提。

---

## 三、接入与鉴权

### Q9：首期接 Desktop 远控还是 Hub（Server）？

**首期只接 Desktop 远控。** 原因：

- `useRemoteApp` 已完整覆盖远控链路：配对、设备认证、Relay、历史恢复、输出日志、审批、提交队列。
- Hub 的客户端逻辑在 `packages/web/app/useHubController.tsx`，和 Web 界面写在一起，还没抽成可复用模块。

Hub 放第二期：先把 `useHubController` 的连接、恢复和去重逻辑抽到 `src/` 下，再给 RN 复用。

### Q10：两条链路的协议有什么区别？

|      | Desktop 远控                                                       | Hub / Server                                                     |
| ---- | ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| 入口 | `/ws`，自定义事件协议（`MobileClientEvent` / `MobileServerEvent`） | `/ws`，JSON-RPC 2.0                                              |
| 认证 | `pair.complete` → `auth.device`；公网另有口令门禁或账号 Relay 门禁 | Cookie 会话或 `Authorization: Bearer`                            |
| 恢复 | `session.historyView` / `outputJournal` / `sync`，带能力协商       | 快照 + liveStream + `epoch/sequence` 游标（`hub/run-replay.ts`） |
| 定义 | `packages/core/src/protocol/mobile-remote-types.ts:108`            | `packages/server/src/serve/headless-server.ts`                   |

### Q11：原生 App 走账号 Relay 有什么已知障碍？

有一个需要先定方案的点：**Relay 模式下 WS 升级要求 `Origin` 头严格等于 `publicBaseUrl`**（`packages/server/src/mobile-remote/remote-host-manager.ts:196`、`:516`，`requireOrigin = true`）。

- 浏览器自动带 Origin，所以 Web 端没问题。
- RN 的 WebSocket 默认不带浏览器 Origin。技术上可以手动设置这个头，但 Origin 校验本来是防跨站伪造的浏览器侧防线，让原生 App 冒充 origin 是一个需要明确决定的设计取舍，不能顺手绕过。

可选方案：

1. 原生 App 显式发送与 `publicBaseUrl` 一致的 Origin，并在文档里记录这是有意为之。
2. 服务端为原生客户端增加一条明确的认证路径：不依赖 Origin，改为只认 header 凭据，不接受 Cookie。

建议**样板阶段先用方案 1 跑通，正式版前评估方案 2**。

凭据方面已有基础：Relay 访问除 Cookie 外也接受 `x-codeshell-host-access` 头（`remote-host-manager.ts:523`、`account-relay-access.ts:25`），并且 Cookie 和 header 同时存在时会校验二者一致。原生 App 应走 header，不要依赖 Cookie jar。

### Q12：局域网直连和 Tunnel 模式呢？

非 Relay 模式下，公网访问由口令门禁（`gate.allows`）保护，不检查 Origin。局域网直连不经过这层门禁。这两种模式对原生 App 的阻碍比 Relay 小，适合作为最早的联调环境。

### Q13：配对码和凭据怎么存？

- 扫码得到的配对 token 只用一次，完成 `pair.complete` 后丢弃，不落盘。
- 配对后得到的设备 ID 和密钥（`deviceCredential.ts`）存 SecureStore（iOS Keychain / Android Keystore），不能放 AsyncStorage 或 MMKV 明文。
- Relay 账号凭据同样放 SecureStore，并处理过期续期（`AccountRelaySessionExpired`）。
- 多个 Host 的凭据和缓存按 Host 隔离，不能只凭 `sessionId` 混用。

---

## 四、同步与可靠性

### Q14：断线重连怎么做？

复用 `useRemoteSocket` / `useRemoteApp` 现有的恢复语义，只替换触发信号：

| 浏览器信号                   | RN 替代                              |
| ---------------------------- | ------------------------------------ |
| `visibilitychange` → visible | `AppState` 变为 `active`             |
| `online`                     | NetInfo 恢复连接                     |
| `focus` / `pageshow`         | `AppState` 变为 `active`（合并处理） |

App 从后台回到前台时，按现有逻辑走 resync，或者重连后刷新会话、历史和审批。

### Q15：App 被系统杀掉后，正在运行的任务怎么办？

任务在 Desktop / Server 上执行，不受手机影响。App 重新打开后：

1. 重新认证；
2. 按能力协商结果拉历史快照和输出日志；
3. 合并期间收到的实时事件，按游标去重；
4. 重新同步待审批项。

**连接断开不代表任务结束**，界面要显示"状态待同步"，不能把运行中的任务标成完成。

### Q16：点发送后立刻断网，会重复执行吗？

现有协议有 `clientMessageId`，`useRemoteApp` 里也有提交队列和"结果不确定"的处理。原则：**超时不等于没收到，不能自动重发同一条消息。** 重连后先核对，再决定是否重试。

这部分的完整幂等保证在实现前还要逐条核验，不能只因为看到了 `clientMessageId` 就认定"恰好执行一次"。

### Q17：本地要缓存什么？

- 按 Host / 会话隔离的消息缓存，用于快速显示；
- 输出游标和恢复身份；
- 待确认的提交；
- 附件上传状态；
- 草稿。

**本地缓存不是权威状态**，打开后以远端同步结果为准。

---

## 五、UI 与渲染

### Q18：聊天列表用什么组件？

优先评估 FlashList；对比 FlatList，用真实长会话样本（上千条消息、大段工具输出、代码块）在真机上测。要点：

- 流式 token 合批后再更新，不要每个 delta 都触发重渲染；
- 历史消息布局稳定，避免高度跳动；
- 只在用户位于底部时自动跟随；
- 长工具输出默认折叠，按需展开。

### Q19：Markdown 怎么渲染？

用 CodeShell 的真实消息样本去评估现有的 RN Markdown 库（代码块、表格、长行横向滚动、选区复制、中英混排），现在不预先指定具体库。如果都不达标，代码块这类区域可以局部换原生组件。

### Q20：Panel 怎么办？

首版不做。后续用局部 WebView 承载已适配的 Panel，继续走现有 Host 的授权和 bridge 边界，**不给 WebView 开放任意调用手机原生能力的接口**。

---

## 六、附件、推送与发布

### Q21：附件怎么上传？

手机路径不能直接传给远端。流程：照片 / 文件选择器 → 读出内容 → 按现有协议 `attachment.upload.begin` 申请（`mobile-remote-types.ts:129`）→ 上传到 `/api/mobile/uploads/:id`（`remote-host-manager.ts:439`）。图片压缩用 `expo-image-manipulator` 代替 canvas。处理取消、权限过期和失败重试。

### Q22：推送有现成的吗？

**没有。** 这和选 RN 还是原生无关，需要单独设计：Host 侧事件 → 通知服务 + 设备订阅 → APNs / FCM → 点开后重新认证并同步。推送内容默认不带敏感正文。自部署且没配通知服务时，App 要明确提示后台通知不可用。

### Q23：工程放哪里？要进 Bun workspace 吗？

建议 `apps/mobile/`（目录名待定）。RN / Metro 和 Bun workspace 的依赖解析需要先验证：

- 优先让 Metro 直接解析 `@cjhyy/code-shell-web` 源码或构建产物；
- 如果和 Bun workspace 冲突，就把 App 放在独立的包管理范围里，用构建产物引用共享包。

另外要确认这次新增的测试文件不会顶到现有测试分片的上限。

### Q24：发布怎么做？

EAS Build 出包；TestFlight / Android 内部测试轨道做内测。OTA 更新只用于 JS 层修复，涉及原生模块的改动走商店审核。

---

## 七、实施顺序

### Q25：第一步做什么？

1. **抽适配层**（只动 `packages/web`）：`storage`、`useRemoteSocket`、生命周期、`fetch` 做成可注入的接口，Web / Desktop 行为不变，现有测试全绿。
2. **RN 样板**（先做一个平台）：局域网直连 Desktop → 扫码配对 → 选会话 → 发消息 → 流式 Markdown → 工具卡片 → 审批 → 杀进程后恢复。
3. **真机体验评审**：键盘、长列表、文本选择、导航手势。不达标的区域局部换原生组件。
4. **另一平台 + Relay 公网**：先确定 Q11 的 Origin 方案。
5. **第二期**：抽出 Hub 客户端逻辑、附件、推送、Panel。

### Q26：验收用什么场景？

| 场景                | 必须达到                 |
| ------------------- | ------------------------ |
| 点发送后立刻断网    | 不盲目重发，不重复执行   |
| 加载历史时还在输出  | 不丢消息、不重复追加     |
| App 被杀后重新打开  | 恢复远端状态，不伪造完成 |
| 另一设备处理了审批  | 当前审批及时失效或刷新   |
| Host 重启、游标失效 | 重新同步，不错误拼接     |
| 切换会话或 Host     | 不串消息、不串权限       |
| 设备凭据被撤销      | 连接失效，停止操作       |
| 长会话 + 大工具输出 | 滚动、输入、选区仍然可用 |

---

## 八、风险与未验证项

- 只做了静态检查：统计了浏览器 API 的使用位置，**没有在 Hermes / RN 里实际跑过**这些模块。
- `@cjhyy/code-shell-web` 目前声明自己"Browser-only"，抽适配层会影响 Web 和 Desktop 手机页，回归范围需要覆盖这两处。
- Relay 的 Origin 校验（Q11）需要做一个明确的设计决定。
- `clientMessageId` 的端到端幂等保证还没逐条核验（Q16）。
- Metro 与 Bun workspace 的兼容性没有验证（Q23）。
- 推送链路完全没有（Q22）。
