import React from "react";
import { relativeTime } from "../src/lib/format.js";
import { filterCloudHistory } from "./SessionSidebarTools.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import type { ConversationLink, WorkbenchController } from "./workbench-types.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";

export type CloudProjectTool = "files" | "skills" | "panels";

export function CloudHistory({
  controller,
  sessions = controller.sessions,
  links,
  projectName,
  onManage,
  onOpen,
}: {
  controller: WorkbenchController;
  sessions?: WorkbenchController["sessions"];
  projectName?: string;
  links?: ReadonlyMap<string, ConversationLink>;
  onManage?: () => void;
  onOpen: (id: string) => void;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const [query, setQuery] = React.useState("");
  const title = translate("history");
  const searchLabel = translate("searchConversations");
  const results = filterCloudHistory(sessions, query, translate("unnamedSession"));
  return (
    <section className="hub-library cloud-history" aria-label={title}>
      <header className="library-heading">
        <h1>{title}</h1>
        {onManage && (
          <button className="library-button" onClick={onManage}>
            {translate("manageProjectHistory")}
          </button>
        )}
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
            {sessions.length
              ? translate("noMatchingQuery", {
                  query: query.trim(),
                })
              : translate("cloudChatHistoryEmpty")}
          </p>
        )}
        {results.map((item) => {
          const timestamp = item.lastActiveAt ?? item.startedAt;
          const label = item.customTitle || item.title || translate("unnamedSession");
          return (
            <button
              key={item.sessionId}
              className="home-row"
              onClick={() => onOpen(item.sessionId)}
            >
              <WorkbenchIcon
                name={
                  (
                    links?.has(item.sessionId)
                      ? item.sessionId.startsWith("project:")
                      : !!projectName
                  )
                    ? "folder"
                    : "chat"
                }
              />
              <span>
                <strong>{label}</strong>
                <small title={new Date(timestamp).toLocaleString()}>
                  {relativeTime(timestamp, Date.now(), language)} ·{" "}
                  {links?.get(item.sessionId)?.source ??
                    projectName ??
                    translate("turnCount", { count: item.turnCount })}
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
