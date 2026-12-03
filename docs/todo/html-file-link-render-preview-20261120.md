# 本地 HTML 链接应渲染页面，而不是显示源码

记录于 2026-11-20 · 状态：桌面端与手机/web 端均已实现（2026-12-01，未提交）

## 现象

Codex 桌面版的 dock 可以直接打开一个 `file://` 链接，例如
`file:///…/codeshell/.code-shell/artifacts/architecture-review-20261110/architecture-review-preview.html`，
并**把 HTML 渲染成页面**展示。CodeShell 在这里不如它：

| 链接形式                                  | CodeShell 当前行为                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `file:///abs/x.html`（带 `file://` 前缀） | `decodeLocalPathHref` 不认 `file:` 前缀 → 不当本地路径；`openRemoteMarkdownLink` 只处理 `http(s)` → **点了没反应** |
| `/abs/x.html` 或 `codeshell-path:`        | `PathLink` → `openFileTarget` → `codeshell:open-file` → Files 面板**显示源码**；⌘/Ctrl 点击才会交给系统默认应用    |
| Write 工具产出的 `.html` 附件卡           | 归类为 `html` 附件，打开同样走 Files 面板源码视图                                                                  |

相关代码：

- `packages/desktop/src/renderer/markdown/remarkPathLinks.ts`（`decodeLocalPathHref`）
- `packages/desktop/src/renderer/Markdown.tsx`（`a` 渲染、`openRemoteMarkdownLink`）
- `packages/desktop/src/renderer/chat/openWith.ts`（`openFileTarget` / `openInternalPanel`）
- `packages/desktop/src/renderer/app/usePanelBuckets.ts`（`codeshell:open-file` 的监听方）
- `packages/desktop/src/renderer/tool-cards/AttachmentCard.tsx`（`html` 附件）

## 要做

1. `decodeLocalPathHref` 能识别 `file://` URL，转成本地路径（注意 URL 编码，例如中文路径
   `%E4%B8%AA`）。
2. `.html` / `.htm` 默认打开**渲染预览**（在 dock 或浏览器面板里），并提供"查看源码"切换；
   Markdown 链接和 html 附件卡用同一套规则。
3. 渲染时需要做安全隔离：
   - 页面不能拿到 preload / `window.codeshell`；
   - 相对资源（css/js/图片）只能从该文件所在目录读取；
   - 页面跳到外链时交给浏览器面板或外部浏览器。
     参考现有面板 / 浏览器 partition 的隔离方式，别直接给 renderer 开 `file://`
     （`webSecurity` 和 CSP 都有意挡着）。
4. 手机端 / web 端（`/mobile` 渲染的 web DesktopApp）也要能看：走 host 提供的静态文件服务，
   注意 asar 和 `.unpacked` 的坑，以及 WebKit 在 opaque sandbox 里 CSP `'self'` 不生效的问题。

## 验收

- 在对话里点上面那个 `file://` 链接，能看到渲染后的架构评审页面，CSS / JS 正常生效。
- 点普通绝对路径的 `.html` 也会渲染；可以切到源码视图。
- 页面里的脚本拿不到 `window.codeshell`。
