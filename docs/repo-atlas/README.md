# CodeShell 源码架构图谱

默认入口是[执行流程图](flow/README.md)。打开生成目录中的 **flow.html** 可以从操作进入条件分支、下一步和函数实现。**CodeShell-Flow.html** 是可单独复制的离线版本。下文记录源数据、引用索引和复现方式。

这份图谱从两个固定的 Git 树生成。主仓覆盖 Desktop、Core、Server、Web、TUI、手机应用和其余工作区包。服务仓覆盖 Account、Link、Device Relay、Cloud Control、共享代码、部署配置与测试。文档、图片和音频也各自有文件节点。

| 源码快照 | 固定版本 |
| --- | --- |
| CodeShell | [0687094c6，0.12.0-rc.5](https://github.com/cjhyy/codeshell/tree/0687094c6da8b6c4c181c6c8b99afee015d0e610) |
| codeshell-services | [8134da6，0.2.0](https://github.com/cjhyy/codeshell-services/tree/8134da6ffcc294139415cd929e75300ebea85a95) |
| 服务仓使用的 CodeShell 发布包 | [锁文件](https://github.com/cjhyy/codeshell-services/blob/8134da6ffcc294139415cd929e75300ebea85a95/package-lock.json)和[v0.10.1 源码](https://github.com/cjhyy/codeshell/tree/e0152845d6d87d666c3566cc7da0d3de7610a745) |

## 怎么打开

用现代浏览器打开输出目录中的 `index.html`。保留同目录的 `data/`，页面会按需读取内容。文件树、全文检索、二进制预览、源码跳转和各类关系图都支持离线使用。点击“固定提交”可到 GitHub 核对原文。

| 输出文件 | 适合的用法 |
| --- | --- |
| `index.html` | 默认打开执行流程图。已有源码深链接仍可定位到对应位置 |
| `repo-map.svg` | 放大查看 10,043 个有名称的文件节点；点击文件名进入离线引用图，点击“源码”查看固定提交 |
| `server.html` | 直接进入主仓 Server 和独立服务仓的流程、路由与源码，放在 `index.html` 旁使用 |
| `mimi-chat.html` | 从输入消息开始逐步阅读桌面 Mimi 聊天，放在 `index.html` 旁使用 |
| `mimi.html` | 单独查看 Mimi 双窗口、Host 与模型运行时的分发图，可导出图片 |
| `atlas-full.html` | 把整个交互图谱带到另一台电脑，含两仓文件原文、图片、音频及独立 Mimi 图 |

执行流程的生成和验收步骤见[流程图生成器](flow/README.md)。以下读图指南描述作为底层证据使用的源码索引。

## 按问题读图

- **桌面 Mimi 怎样聊天。** 打开“功能路径 → 桌面 Mimi 如何聊天”。桌宠伴随窗口和工作台聊天共用 `pet:dispatch`。沿分支进入 `PetDispatchService`，可以追到原生 worker 的 `agent/run`、外部模型的会话适配，以及流事件如何回到聊天行。另有外部 Codex / Claude Code 和工作会话委派的专题。[窗口桥接](https://github.com/cjhyy/codeshell/blob/0687094c6da8b6c4c181c6c8b99afee015d0e610/packages/desktop/src/preload/pet-api.ts) · [调度服务](https://github.com/cjhyy/codeshell/blob/0687094c6da8b6c4c181c6c8b99afee015d0e610/packages/desktop/src/main/pet/pet-dispatch-service.ts)
- **某个功能何时加载。** “桌面功能加载表”列出视图标识、注册位置、渲染分支、静态或按需导入和组件实现。“包导出与进程入口”还原发布包路径、二进制命令、桌面构建入口和网页入口。“工具、命令与开关”可查 Mimi 的 `DelegateWork`、Coding 的 `DriveAgent`、TUI 命令及功能开关。
- **Server 如何处理请求。** “接口与装配”按宿主或子目录筛选 HTTP、IPC、协议与事件。“服务端路由分支”可展开判断条件、分支起止行及其中的调用。账号、Link、Hub、项目运行时、手机远控、WebSocket 和网站注册各有源码路径。服务仓导入共享包时，还可以打开锁定版本的历史源码。
- **谁依赖谁。** 模块依赖矩阵按引用方和目标展示次数，点击格子查看组成这个数字的每一条导入，再向下展开目录。逐文件引用图显示声明的来源与使用者，支持同文件引用、反向引用、调用和 JSX 组件筛选。
- **查非常细的内容。** 打开“检索 → 按任意源码原文查找”，输入配置键、表达式、日志文字或命令。结果按文件、行和列展开。查看编译器识别出的引用时，可以定位到仓内声明、TypeScript 标准库声明或导入语句。每个文件均保留完整原文。

## 覆盖和证据

| 可从总图展开的内容 | 数量 |
| --- | ---: |
| 仓内源码、配置、文档等原文 | 9,836 份，共 2,378,716 行 |
| 仓内二进制资源 | 207 份 |
| 标识符引用位置 | 2,352,367 处 |
| 可跳到仓内声明 | 1,491,071 处 |
| 可跳到 TypeScript 标准库声明 | 251,089 处 |
| 可回到导入语句 | 238,447 处 |
| 只定位到使用处 | 371,760 处 |
| 调用表达式与控制流位置 | 769,520 和 292,848 处 |
| 服务端 HTTP 条件分支 | 258 处，主仓 147、服务仓 111 |
| 明确登记的 Core、Coding 和 Mimi 工具 | 59、10、22 项 |
| TUI 斜杠命令及插件命令模板 | 46 项 |
| Core 功能开关 | 11 项 |

- Git 文件树是文件范围的依据。两仓共 10,043 个跟踪文件，含测试、示例、工作流、配置和二进制资源。第三方 Panel 的加载机制在图内。独立 Panel 仓的业务实现、部署实例、用户数据目录与外部供应商后台属于其他来源。
- JS / TS 使用 TypeScript 5.9.3 编译器 API 提取声明、引用、调用、控制流和模块边。源码坐标使用 1 起始的行、列。编译器能确定的重载与别名指向代表声明。同一行可以有多个声明。静态分析不能给出的目标保留原始表达式，可沿所在行查找。
- 源码索引另含 Python AST、两个 Swift 原生程序的编译器引用、JSON 配置字段，以及 Shell、PowerShell、HTML、CSS、Markdown 与工作流大纲。图片和音频按 Git 原始字节提供离线预览或下载。
- “加载路径”显示从已知进程入口沿模块关系找到的一条最短路径。类型导入和文档链接不参与路径计算。动态导入、选中的模型、插件安装、系统平台和运行时权限决定具体执行分支。“服务端路由分支”记录源码中的路径判断，也包含拒绝条件和子分支。相同通道名可用于查找两端的实现。
- “功能路径”中的 24 张专题图共 212 个源码步骤。每一步均保存证据行的原文。另有 57 项桌面界面装配、109 项进程或包入口，以及按声明生成的工具、命令和开关目录。精确的引用数量、路由数量和各仓计数见总图的“覆盖范围”。
- 验证器逐一对照 Git blob、正反向引用、边与源码坐标，核对两种 HTML 版的数据块、全文检索原文，以及 SVG 上每个文件节点的两个链接。浏览器验收在离线模式运行，覆盖桌面及手机尺寸。

## 复现

在包含此文档的 CodeShell 检出目录执行以下命令。需要本机能读取上述两个 Git 提交与 v0.10.1 提交、Git、tar、Node.js、Python 3.10 或以上，以及项目已安装的 TypeScript。生成带 Swift 语义引用的同等结果还需要 macOS 上的 `swiftc`、`xcrun` 和 SDK。其他系统可以生成 Swift 源码大纲。

```sh
atlas_tools="$PWD/docs/repo-atlas/tools"
atlas_work="$(mktemp -d)"
atlas_out="$PWD/out/repo-atlas-20261202"
atlas_services="../codeshell-services"
export ATLAS_TYPESCRIPT="$PWD/node_modules/typescript"
python3 "$atlas_tools/prepare.py" "$PWD" "$atlas_services" "$atlas_work"
python3 "$atlas_tools/assemble.py" "$atlas_work" "$atlas_out"
python3 "$atlas_tools/verify.py" "$atlas_out" "$PWD" "$atlas_services"
```

`atlas_services` 可指向服务仓的任意本地检出。在独立 worktree 中，可以将 `ATLAS_TYPESCRIPT` 指向已有依赖的 CodeShell 检出。切换快照时使用新的临时目录和输出目录。生成的大文件放在 `out/`，本目录保留生成器、流程证据和 Mimi 独立图。

浏览器验收可用已安装的 Playwright Chromium，也可以通过 `ATLAS_PLAYWRIGHT` 指定本地 `playwright-core` 包、通过 `ATLAS_BROWSER` 指定 Chromium 可执行文件。设置 `ATLAS_QA_DIR` 会保存总览、依赖矩阵、地图和手机布局截图。

```sh
node "$atlas_tools/smoke.cjs" "$atlas_out"
```

[流程与证据锚点](paths.txt) · [Mimi 图形源文件](runtime.json) · [Mimi 独立图](mimi.html) · [全量校验器](tools/verify.py)
