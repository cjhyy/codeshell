# IN-12 删除旧手机界面并同步扩展产物

Desktop 的手机入口通过 main.tsx 挂载共享 Web DesktopApp。删除仅由旧 App 及其测试引用的组件、样式和路径别名，保留线上入口、PWA 资源和实际 Web 测试。

使用锁定的扩展构建脚本重新生成 service-worker.js，连续构建确认相同输出，再核对手机端产物和 Desktop 类型检查。
