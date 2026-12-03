# TG-3 · Codex 线程状态

对照本机 Codex CLI 0.172.0 生成的常规和 experimental JSON Schema。线程的 activeFlags 表示在等审批或输入，systemError 是线程异常。结束一轮仍以原有 turn/completed 和错误处理为准。状态不创建审批回执。已启用 experimental 的连接在轮末读取一页后台终端，展示进程标识，保留业务会话隔离和原始终态。
