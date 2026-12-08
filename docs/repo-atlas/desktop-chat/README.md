# 桌面 Chat 执行流程

打开 [桌面 Chat 详图](desktop-chat.html)。首页将模型选择、是否派活、Work 是否接纳画成三个判断。两条模型路径在宿主处理管理轮结果时汇合；点击总览中的节点可查看压缩连线包含的中间步骤。左侧四条路线分别追踪 Mimi 派活、Work 账本、普通 Work 对话以及失败重发。路线画布左侧是示例主线，右侧显示同一步的其他去向和触发条件。点击右侧步骤可继续展开。阶段视图用虚线框标出跨专题出口。源码面板支持从引用处进入函数控制流，选择分支、回退和阅读完整文件，复制单个 HTML 即可离线使用。右上角的委派总览可单独导出。

本专题引用主仓提交 `47f32cecaaeb402fda1ad37c4fe380685ea77b8b`。先前总图的主仓和服务仓快照分别是 `0687094c6` 和 `8134da6f`。专题中的箭头表达源码允许的行为，读取历史、投影刷新、并行接纳和用户主动操作都标有条件。四条阅读路线示范不同场景。外部运行时的边界止于适配器和回执。代码步进表示选定函数内的静态控制流，动态跨进程调用由上层人工核对的业务连线说明。

## 复建

`flows.txt` 保存步骤、条件和固定提交的源码行区间。`build.cjs` 从 Git 对象读取文件、检查引用、抽取函数控制流，并将源码、布局与概览打包为 `desktop-chat.html`。它复用原图谱提交 `347ac5635` 中的 `docs/repo-atlas/flow` 工具，以及仓库的 TypeScript。`overview.json` 和 `overview.html` 是 archify 的流程源和验证后的概览；专题内嵌版本使用本机字体。

从本工作树根目录运行以下命令，将环境变量指向本机对应的两个目录。

```sh
export ATLAS_FLOW_TOOLS=/path/to/repo-atlas-worktree/docs/repo-atlas/flow
export ATLAS_TYPESCRIPT=/path/to/codeshell/node_modules/typescript
node docs/repo-atlas/desktop-chat/build.cjs
node --test docs/repo-atlas/desktop-chat/branches.test.cjs
python3 docs/repo-atlas/desktop-chat/attach.py /path/to/out/repo-atlas-20261202
```

连接脚本更新原图的本地导航，并把新专题嵌入旧的单文件离线版。重复执行会替换同一入口。重建旧图后可再次运行此步骤。
