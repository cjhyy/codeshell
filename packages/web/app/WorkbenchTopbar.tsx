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
}: {
  view: WorkbenchLocation["view"];
  currentTitle: string;
  workspaceName: string;
  web: boolean;
  plainChat: boolean;
}) {
  const { translate } = useWorkbenchLanguage();
  return (
    <>
      {view === "home" ? (
        <strong className="home-brand">{web ? translate("webRemote") : "CodeShell"}</strong>
      ) : plainChat ? (
        <span className="topbar-title" title={currentTitle}>
          {currentTitle}
        </span>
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
  toolPage,
  desktopHome,
  onReturn,
  onComputers,
}: {
  desktopHome: boolean;
  toolPage?: boolean;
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
          aria-label={translate("backToChat")}
          title={translate("backToChat")}
          onClick={onReturn}
        >
          <WorkbenchIcon name="arrow" />
          <span>{translate(toolPage ? "backToChat" : "chat")}</span>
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
