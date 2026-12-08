# CodeShell 执行流程图

打开生成目录里的 **flow.html**，在同一张画布上从业务流程进入函数体。在电脑上拖动画布或使用滚轮，在触屏上拖动或双指缩放。**CodeShell-Flow.html** 将图、源码、引用和布局代码装在一个 HTML 里，可以单独复制到另一台电脑。

## 从一次操作读起

- **桌面 Mimi**　点击「Mimi 聊天」，从「气泡发送」或「工作台发送」走到同一条 IPC。点节点后，在「下一步」选择分支。外部运行时可以继续走到服务接纳、Codex 或 Claude Code 的输入适配和回执写入，再回到 Host。原生分支可以走到会话队列和模型循环。
- **服务端**　点击「Server 请求」，可分别追到健康检查、口令、Hub 认证、静态响应或上传。点击「按顺序匹配业务处理器」，可以依次查看八个短路返回。导航里还有 WebSocket 的握手、帧派发与回包，以及独立服务仓的账号、Link、中继和 Cloud Control。
- **加载功能**　在业务流程中搜索视图名或工具名。桌面功能图保留注册、启用条件、渲染位置、静态或按需引入和目标组件。IPC 图按源码中的通道、通信方向和方法配对双方。配置开关的虚线指向读取它的位置。
- **进入代码**　选中步骤后，点击「展开函数流程」。箭头区分判断、循环、短路、可选链、挂起、返回及显式异常处理。点击调用节点可进入编译器能解析的实现，回调和组件有各自的展开入口。「查看本步代码引用」列出所在行的标识符，仓内可解析的条目可以继续跳转。在 JS/TS 函数内点击「按求值顺序展开表达式」，可在同一张图上看到读取参数、访问属性、调用、短路与运算的顺序。每个节点保留源码位置和原文。

## 图中证据

业务步骤取自 [固定的两份源码快照](../README.md)。主仓为 0687094c6，服务仓为 8134da6f。静态流程表达代码允许经过的路径。分支是否实际发生、哪个窗口正在订阅、外部模型或第三方服务内部怎样执行，取决于运行环境。图上把启动时绑定、回调定义和具体执行分别标注。服务仓对发布包的引用和主仓当前源码之间保留版本边界。

控制流生成器处理两个快照中全部 6,734 份 JS/TS 文件，包括测试、类型声明和模块入口。另按对应语法提取 21 份原生代码或脚本。函数、字段初始化、命令和模块各有独立入口。一个节点可以覆盖一整条语句。求值图覆盖常见运算、赋值和调用，其他语法保留完整源码。原生平台 API、反射和动态回调以可见调用位置为界。异常边覆盖显式跳转及受保护调用的可能异常。图中的总数包含入口、正常出口及异常出口，浏览器隐藏孤立的合成出口。

SVG 总图展示业务层流程和跨区连接。函数控制流按需加入交互画布，避免首次打开就排版数百万个节点。跨区虚线及「关联流程」显示进入另一层的证据。命中路径判断时，流程展示实际分支的首段和退出位置，剩余部分可以在所属函数中继续。源码按钮展示当前快照。

## 生成与核验

先按[上级文档](../README.md)生成两仓的固定快照、编译器索引及离线源码包。以下命令使用同一组 atlas_work、atlas_out 和 ATLAS_TYPESCRIPT。原生解析器使用 Python 3.13 及 requirements.txt 中的语法包。脚本只读源码快照，产物写入 atlas_out。


```sh
flow_tools="$PWD/docs/repo-atlas/flow"
python3 -m venv "$atlas_work/flow-venv"
"$atlas_work/flow-venv/bin/python" -m pip install -r "$flow_tools/requirements.txt"
node "$flow_tools/control-check.cjs"
node "$flow_tools/control.cjs" "$atlas_work" "$atlas_out"
"$atlas_work/flow-venv/bin/python" "$flow_tools/native_control.py" "$atlas_work" "$atlas_out"
python3 "$flow_tools/scenes.py" "$atlas_work" "$atlas_out" "$atlas_work/processes.json"
node "$flow_tools/compose.cjs" "$atlas_work/processes.json" "$atlas_out"
node "$flow_tools/verify.cjs" "$atlas_work" "$atlas_out"
node "$flow_tools/standalone.cjs" "$atlas_out"
node "$flow_tools/smoke.cjs" "$atlas_out"
```

浏览器核验需要 Playwright Chromium。环境变量 ATLAS_PLAYWRIGHT 可指向本机的 playwright-core 包，CHROME_PATH 可指向本机的 Chromium 可执行文件。布局引擎及其许可证随生成器保存在 vendor 目录。
