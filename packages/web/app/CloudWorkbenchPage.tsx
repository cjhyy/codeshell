import React from "react";
import { relativeTime } from "../src/lib/format.js";
import { WorkbenchIcon } from "./workbench-icons.js";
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
  const { language, translate } = useWorkbenchLanguage();
  const [query, setQuery] = React.useState("");
  if (page !== "history") {
    const tool = projectTools[page];
    const title = tool.title ? translate(tool.title) : "Skills";
    return (
      <section className="hub-library cloud-project-guide" aria-label={title}>
        <div>
          <WorkbenchIcon name={page === "files" ? "folder" : page} />
          <h1>{title}</h1>
          <p className="library-hint">
            {onProject ? translate(tool.description) : translate("cloudProjectsUnavailable")}
          </p>
          {onProject && (
            <button className="library-button primary" onClick={() => onProject(page)}>
              {translate("openCloudProject")} <WorkbenchIcon name="arrow" />
            </button>
          )}
        </div>
      </section>
    );
  }
  const title = taskMode ? translate("taskHistory") : translate("history");
  const searchLabel = translate(taskMode ? "searchTasks" : "searchConversations");
  const normalized = query.trim().toLowerCase();
  const results = controller.sessions.filter((item) =>
    (item.title || translate("unnamedSession")).toLowerCase().includes(normalized),
  );
  return (
    <section className="hub-library cloud-history" aria-label={title}>
      <header className="library-heading">
        <h1>{title}</h1>
        <button className="library-button" onClick={() => void controller.refreshSessions()}>
          {translate("refreshHistory")}
        </button>
      </header>
      <label className="cloud-history-search">
        <WorkbenchIcon name="search" />
        <input
          type="search"
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {controller.connection === "closed" && (
        <p className="library-error" role="alert">
          {controller.error || translate("historyUnavailable")}
        </p>
      )}
      <div className="cloud-history-list" aria-busy={controller.connection === "connecting"}>
        {controller.connection === "connecting" && (
          <p role="status">{translate("loadingHistory")}</p>
        )}
        {controller.connection === "open" && !results.length && (
          <p className="library-empty" role="status">
            {controller.sessions.length
              ? translate(taskMode ? "noMatchingTaskQuery" : "noMatchingQuery", {
                  query: query.trim(),
                })
              : translate(taskMode ? "cloudTaskHistoryEmpty" : "cloudChatHistoryEmpty")}
          </p>
        )}
        {results.map((item) => {
          const timestamp = item.lastActiveAt ?? item.startedAt;
          const label = item.title || translate("unnamedSession");
          return (
            <button
              key={item.sessionId}
              className="home-row"
              aria-label={label}
              onClick={() => onOpen(item.sessionId)}
            >
              <WorkbenchIcon name={taskMode ? "terminal" : "chat"} />
              <span>
                <strong>{label}</strong>
                <small title={new Date(timestamp).toLocaleString()}>
                  {relativeTime(timestamp, Date.now(), language)} ·{" "}
                  {translate("turnCount", { count: item.turnCount })}
                </small>
              </span>
              <WorkbenchIcon name="chevron" />
            </button>
          );
        })}
      </div>
    </section>
  );
}
