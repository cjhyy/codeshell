# IN-7 独立的商店截图流程

从 Android 截图分支保留模拟器安装和 Gradle 下载重试，从 iOS 分支保留 Expo 模块扫描和模拟器用例。新增手动 workflow，使用指定的已合入提交、隔离测试 Host 和加密截图工件。保留 mobile-native.yml 的正式构建检查。

合并后分别运行 iOS、Android 截图，检查连接、会话列表和对话界面的 PNG。截图运行单独留回执。
