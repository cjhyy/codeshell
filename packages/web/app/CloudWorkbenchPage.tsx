import React from "react";
import type { WorkbenchController } from "./workbench-types.js";

const projectTools = {
  files: { title: "文件", description: "打开云端项目，浏览和编辑项目里的文件。" },
  skills: { title: "Skills", description: "打开云端项目，查看和管理这个项目的 Skills。" },
  panels: { title: "面板", description: "打开云端项目，使用绑定在项目中的面板。" },
};

export type CloudProjectTool = keyof typeof projectTools;

export function CloudWorkbenchPage({
  page,
  controller,
  taskMode,
  onOpen,
  onProject,
}: {
  page: "history" | CloudProjectTool;
  controller: WorkbenchController;
  taskMode: boolean;
  onOpen: (id: string) => void;
  onProject?: (tool: CloudProjectTool) => void;
}) {
  if (page !== "history") {
    const tool = projectTools[page];
    return (
      <section className="hub-library" aria-label={tool.title}>
        <header className="library-heading">
          <h1>{tool.title}</h1>
        </header>
        <p className="library-hint">
          {onProject ? tool.description : "当前账号尚未开通云端项目。"}
        </p>
        {onProject && (
          <button className="library-button primary" onClick={() => onProject(page)}>
            打开云端项目
          </button>
        )}
      </section>
    );
  }
  const title = taskMode ? "历史任务" : "历史对话";
  return (
    <section className="hub-library" aria-label={title}>
      <header className="library-heading">
        <h1>{title}</h1>
        <button className="library-button" onClick={() => void controller.refreshSessions()}>
          刷新
        </button>
      </header>
      {controller.connection === "closed" && (
        <p className="library-error" role="alert">
          {controller.error || "暂时无法读取历史，请刷新重试。"}
        </p>
      )}
      <div className="session-history-list" aria-busy={controller.connection === "connecting"}>
        {controller.connection === "connecting" && <p role="status">正在读取历史…</p>}
        {controller.connection === "open" && !controller.sessions.length && (
          <p className="library-empty">
            {taskMode ? "你还没有保存的云端任务。" : "发出第一条消息后，可以在这里继续对话。"}
          </p>
        )}
        {controller.sessions.map((item) => (
          <article className="session-history-row" key={item.sessionId}>
            <div className="session-history-info">
              <button className="session-history-title" onClick={() => onOpen(item.sessionId)}>
                {item.title}
              </button>
              <div className="session-history-meta">
                <span>{new Date(item.lastActiveAt ?? item.startedAt).toLocaleString()}</span>
                <span>{item.turnCount} 轮</span>
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
