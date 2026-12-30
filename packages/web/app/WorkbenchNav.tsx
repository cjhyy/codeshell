import React from "react";
import type { CloudProjectTool } from "./CloudWorkbenchPage.js";
import type { WorkbenchView } from "./website-routes.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";

/** The sidebar and compact switcher use identical destinations and guards. */
export function WorkspaceTools({
  active,
  onOpen,
}: {
  active?: CloudProjectTool;
  onOpen: (tool: CloudProjectTool) => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return (["files", "skills", "panels"] as const).map((tool) => {
    const label = tool === "skills" ? "Skills" : translate(tool);
    return (
      <button
        key={tool}
        type="button"
        title={label}
        className={active === tool ? "nav-button active" : "nav-button"}
        aria-current={active === tool ? "page" : undefined}
        onClick={() => onOpen(tool)}
      >
        <WorkbenchIcon name={tool === "files" ? "documents" : tool} />
        <span>{label}</span>
      </button>
    );
  });
}

/** Primary sidebar navigation. Navigation guards and dirty-state prompts stay with the caller. */
export function WorkbenchNav({
  web,
  plainChat,
  websiteComputer,
  hub,
  terminal,
  view,
  activeTool,
  desktopProject,
  settingsNavActive,
  projectName,
  newSessionButton,
  onHome,
  onCommands,
  onSearch,
  onBackToProjects,
  onComputers,
  onNavigate,
  onTool,
  onSettings,
}: {
  web?: boolean;
  plainChat: boolean;
  websiteComputer: boolean;
  hub: boolean;
  terminal: boolean;
  view: WorkbenchView | "panel" | "home";
  onHome?: () => void;
  activeTool?: CloudProjectTool;
  desktopProject?: React.ReactNode;
  settingsNavActive: boolean;
  projectName?: string;
  newSessionButton: React.ReactNode;
  onCommands: () => void;
  onSearch: () => void;
  onBackToProjects?: () => void;
  onComputers?: () => void;
  onNavigate: (view: "chat" | "terminal" | "history") => void;
  onTool: (tool: CloudProjectTool) => void;
  onSettings: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const page = (active: boolean) => ({
    className: `nav-button${active ? " active" : ""}`,
    "aria-current": active ? ("page" as const) : undefined,
  });
  const websiteProject = Boolean(hub && onComputers && onBackToProjects && !plainChat);
  const computers = onComputers && !websiteProject && !plainChat && (
    <button title={translate("myComputers")} className="nav-button" onClick={onComputers}>
      <WorkbenchIcon name="computer" />
      <span>{translate("myComputers")}</span>
    </button>
  );
  const tools = <WorkspaceTools active={activeTool} onOpen={onTool} />;
  const search = (
    <button
      className="nav-button web-quick-search"
      aria-haspopup="dialog"
      aria-keyshortcuts="Meta+P Control+P"
      onClick={onSearch}
    >
      <WorkbenchIcon name="search" />
      <span>{translate("searchConversations")}</span>
      {web && <kbd aria-hidden="true">{/Mac/.test(navigator.platform) ? "⌘ P" : "Ctrl P"}</kbd>}
    </button>
  );
  const website = plainChat || websiteComputer || websiteProject;
  const command = !web && (
    <button
      type="button"
      className={website ? "icon-button" : "nav-button"}
      aria-haspopup="dialog"
      aria-label={translate("commandPalette")}
      title={translate("commandPalette") + " (⌘/Ctrl K)"}
      aria-keyshortcuts="Meta+K Control+K"
      onClick={onCommands}
    >
      <WorkbenchIcon name={website ? "terminal" : "search"} />
      {!website && <span>{translate("commandPalette")}</span>}
    </button>
  );
  const home = onHome && (
    <button title={translate("workspaceHome")} {...page(view === "home")} onClick={onHome}>
      <WorkbenchIcon name={web ? "grid" : "home"} />
      <span>{translate("workspaceHome")}</span>
    </button>
  );
  const terminalButton = terminal ? (
    <button
      title={translate("terminal")}
      {...page(view === "terminal")}
      onClick={() => onNavigate("terminal")}
    >
      <WorkbenchIcon name="terminal" />
      <span>{translate("terminal")}</span>
    </button>
  ) : null;
  return (
    <nav className="workbench-nav" aria-label={translate("primaryNavigation")}>
      {web && search}
      {!websiteComputer && home}
      {website && !web ? (
        <>
          {newSessionButton}
          <div className="cloud-search-actions">
            {search}
            {command}
          </div>
        </>
      ) : (
        command
      )}
      {!plainChat && !websiteProject && onBackToProjects ? (
        <button
          className="nav-button"
          title={projectName || translate("backToProjects")}
          onClick={onBackToProjects}
        >
          <WorkbenchIcon name={web ? "home" : "folder"} />
          <span>{translate("backToProjects")}</span>
        </button>
      ) : null}
      {!website && !web && newSessionButton}
      {!plainChat && computers}
      <button
        title={translate("conversation")}
        {...page(view === "chat")}
        onClick={() => onNavigate("chat")}
      >
        <WorkbenchIcon name="chat" />
        <span>{translate("conversation")}</span>
      </button>
      {!websiteComputer && terminalButton}
      {hub || plainChat ? (
        <>
          <button
            title={translate("history")}
            {...page(view === "history")}
            onClick={() => onNavigate("history")}
          >
            <WorkbenchIcon name="history" />
            <span>{translate("history")}</span>
          </button>
          {(plainChat || websiteProject) && onBackToProjects && (
            <>
              <div className="rail-section-label">{translate("workspace")}</div>
              <button
                className="nav-button cloud-project-trigger"
                onClick={onBackToProjects}
                aria-haspopup="dialog"
                title={projectName || translate("projects")}
              >
                <WorkbenchIcon name="folder" />
                <span>{projectName || translate("projects")}</span>
                <WorkbenchIcon name="chevron" />
              </button>
            </>
          )}
          {websiteComputer && (
            <>
              <div className="rail-section-label">{translate("workspace")}</div>
              {desktopProject}
            </>
          )}
          {website
            ? (websiteComputer || onBackToProjects) && (
                <div className="workspace-tool-list">{tools}</div>
              )
            : tools}
          <button title={translate("settings")} {...page(settingsNavActive)} onClick={onSettings}>
            <WorkbenchIcon name="settings" />
            <span>{translate("settings")}</span>
          </button>
        </>
      ) : null}
      {websiteComputer && (
        <>
          <div className="rail-section-label">{translate("desktop")}</div>
          {home}
          {terminalButton}
        </>
      )}
    </nav>
  );
}
