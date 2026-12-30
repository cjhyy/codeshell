import React from "react";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import type { WorkbenchLocation } from "./useWorkbenchNavigation.js";

export function WorkbenchTitle({
  view,
  currentTitle,
  workspaceName,
  web,
  plainChat,
  taskMode,
  showWelcome,
  onCloudTasks,
  onChat,
}: {
  view: WorkbenchLocation["view"];
  currentTitle: string;
  workspaceName: string;
  web: boolean;
  plainChat: boolean;
  taskMode: boolean;
  showWelcome: boolean;
  onCloudTasks?: () => void;
  onChat?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return (
    <>
      {web && plainChat && onCloudTasks && onChat && (
        <span
          className="web-title"
          title={currentTitle}
          aria-hidden={view === "chat" && !showWelcome}
        >
          {currentTitle}
        </span>
      )}
      {plainChat && onCloudTasks && onChat ? (
        <nav className="conversation-modes" aria-label={translate("workModes")}>
          <button
            aria-current={!taskMode ? "page" : undefined}
            onClick={() => taskMode && onChat()}
          >
            <WorkbenchIcon name="chat" />
            {translate("chat")}
          </button>
          <button
            aria-current={taskMode ? "page" : undefined}
            onClick={() => !taskMode && onCloudTasks()}
          >
            <WorkbenchIcon name="terminal" />
            {translate("cloudTasks")}
          </button>
        </nav>
      ) : view === "home" ? (
        <strong className="home-brand">{web ? translate("webRemote") : "CodeShell"}</strong>
      ) : plainChat ? (
        <span className="topbar-title">{currentTitle}</span>
      ) : (
        <div className="topbar-context">
          <span
            className="topbar-project"
            aria-label={translate("currentProject")}
            title={workspaceName}
          >
            {workspaceName}
          </span>
          <span className="topbar-title" title={currentTitle}>
            {currentTitle}
          </span>
        </div>
      )}
    </>
  );
}

export function WorkspaceActions({
  desktopHome,
  backToTasks,
  onReturn,
  onComputers,
}: {
  desktopHome: boolean;
  backToTasks?: boolean;
  onReturn?: () => void;
  onComputers?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return (
    <>
      {onReturn && (
        <button
          type="button"
          className="workbench-back cloud-conversation-back"
          aria-label={translate(backToTasks ? "backToTasks" : "backToChat")}
          title={translate(backToTasks ? "backToTasks" : "backToChat")}
          onClick={onReturn}
        >
          <WorkbenchIcon name="arrow" />
          <span>{translate(backToTasks ? "cloudTasks" : "chat")}</span>
        </button>
      )}
      {onComputers && (
        <button
          className="workspace-switch"
          type="button"
          aria-haspopup="dialog"
          aria-label={`${translate("switchWorkspace")} · ${translate(desktopHome ? "desktop" : "cloudWorkspace")}`}
          title={translate("switchWorkspace")}
          onClick={onComputers}
        >
          <WorkbenchIcon name={desktopHome ? "computer" : "cloud"} />
          <span>{translate(desktopHome ? "desktop" : "cloud")}</span>
          <WorkbenchIcon name={desktopHome ? "switch" : "chevron"} />
        </button>
      )}
    </>
  );
}
