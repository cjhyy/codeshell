import React from "react";
import type { WorkbenchController } from "./workbench-types.js";
import { useWorkbenchLanguage, type WorkbenchMessage } from "./workbench-i18n.js";

const projectTools = {
  files: { title: "files", description: "cloudFilesHint" },
  skills: { title: undefined, description: "cloudSkillsHint" },
  panels: { title: "panels", description: "cloudPanelsHint" },
} satisfies Record<string, { title?: WorkbenchMessage; description: WorkbenchMessage }>;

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
  const { translate } = useWorkbenchLanguage();
  if (page !== "history") {
    const tool = projectTools[page];
    const title = tool.title ? translate(tool.title) : "Skills";
    return (
      <section className="hub-library" aria-label={title}>
        <header className="library-heading">
          <h1>{title}</h1>
        </header>
        <p className="library-hint">
          {onProject ? translate(tool.description) : translate("cloudProjectsUnavailable")}
        </p>
        {onProject && (
          <button className="library-button primary" onClick={() => onProject(page)}>
            {translate("openCloudProject")}
          </button>
        )}
      </section>
    );
  }
  const title = taskMode ? translate("taskHistory") : translate("history");
  return (
    <section className="hub-library" aria-label={title}>
      <header className="library-heading">
        <h1>{title}</h1>
        <button className="library-button" onClick={() => void controller.refreshSessions()}>
          {translate("refreshHistory")}
        </button>
      </header>
      {controller.connection === "closed" && (
        <p className="library-error" role="alert">
          {controller.error || translate("historyUnavailable")}
        </p>
      )}
      <div className="session-history-list" aria-busy={controller.connection === "connecting"}>
        {controller.connection === "connecting" && (
          <p role="status">{translate("loadingHistory")}</p>
        )}
        {controller.connection === "open" && !controller.sessions.length && (
          <p className="library-empty">
            {taskMode ? translate("cloudTaskHistoryEmpty") : translate("cloudChatHistoryEmpty")}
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
                <span>{translate("turnCount", { count: item.turnCount })}</span>
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
