# 第 6 步自动化记录测试对照

自动化展示测试使用合成日志、Core 折叠、公开 v3 校验、共享客户端和桌面组件。旧记录缺少任务输入标识时不展示归属。旧折叠文件仍供子会话详情使用，合并后再删。

| 原测试 | 新测试与实测行为 |
| --- | --- |
| AutomationView.history 的实时任务、同标题异任务、同时间异任务、磁盘标识或提示词 | 同文件改测首条用户输入、错误任务及缺失标识、跨页结果、普通会话续跑、条目分页、归档和撤权。仅凭提示词命中的旧断言改为拒绝。 |
| AutomationView.bound 的绑定对话 | 保留绑定展示、打开、缺失恢复。仅有绑定不代表运行过，存在核实的轮才列出结果。 |
| sessionOptions 的普通或自动化会话、本地重复、空草稿、两种归档、子会话或隐藏项、项目路径、无项目或未知项目 | 同文件改测目录的持久标识、标题、排序、归档和过滤。目录负责唯一性及项目归属，不合并本地副本或按路径猜测。 |
| foldTranscript 的用户与助手、插话、原始时间 | automationItems 的首项核对 Session、一次终答、插话标识及首尾时间。 |
| foldTranscript 的工具、两项停止回放、工具耗时 | automationItems 的中断轮重新打开，核对命令、无折叠头、原始起止时间。停止由终态表达，无需转换转录事件。 |
| foldTranscript 的空输入、无时间戳 | automationItems 的空历史与缺时钟，未填入当前时间。 |
| foldTranscript 的上下文转移 | automationItems 的独立 transfer 边界、来源和正文，无助手消息。 |
| foldTranscript 的运行中、孤儿和正常子代理 | automationItems 的实时与终态条目。读取快照不推断中断，有失败或完成证据时显示对应结果。 |
| foldTranscript 的文件卡顺序 | automationItems 核对终答后到达的整轮文件快照只出现一次，按条目顺序展示。 |
| mergeTranscripts、hydrateOrder、hydrateOrder.steer | 基线 6b46eb88b 已迁移，见同目录各自对照表。 |
