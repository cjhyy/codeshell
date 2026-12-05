# CT-5 退役 Chrome 扩展

电脑操控通过独立 Cua Driver 的窗口与辅助功能接口读取 Chrome。内置浏览器在自己的 Electron webContents 上使用 Puppeteer。两条路径均可在删除扩展后独立运行。

删除扩展资源、通信、启动注册、构建及配对界面。旧版本在 Chrome 配置中登记的宿主调用直接退出，避免打开普通工作台。历史任务的 Playwright 迁移继续保留到 0.13。验收覆盖构建与打包、桌面面板、系统权限和旧启动参数。
