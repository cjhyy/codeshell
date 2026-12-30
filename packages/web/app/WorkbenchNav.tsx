import React from "react";
import type { HubSettingsSection } from "./HubSettings.js";
import type { WorkbenchView } from "./website-routes.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";

/** Primary sidebar navigation. Navigation guards and dirty-state prompts stay with the caller. */
export function WorkbenchNav({
  web,
  plainChat,
  websiteComputer,
  hub,
  terminal,
  view,
  settingsSection,
  settingsNavActive,
  projectName,
  newSessionButton,
  onHome,
  onCommands,
  onSearch,
  onBackToProjects,
  onComputers,
  onNavigate,
  onFiles,
  onSettings,
  onPanels,
}: {
  web?: boolean;
  plainChat: boolean;
  websiteComputer: boolean;
  hub: boolean;
  terminal: boolean;
  view: WorkbenchView | "panel" | "home";
  onHome?: () => void;
  settingsSection: string;
  settingsNavActive: boolean;
  projectName?: string;
  newSessionButton: React.ReactNode;
  onCommands: () => void;
  onSearch: () => void;
  onBackToProjects?: () => void;
  onComputers?: () => void;
  onNavigate: (view: "chat" | "terminal" | "history") => void;
  onFiles: () => void;
  onSettings: (section: HubSettingsSection) => void;
  onPanels: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const page = (active: boolean) => ({
    className: `nav-button${active ? " active" : ""}`,
    "aria-current": active ? ("page" as const) : undefined,
  });
  const skillsActive = view === "settings" && settingsSection === "skills";
  const websiteProject = Boolean(hub && onComputers && onBackToProjects && !plainChat);
  const computers = onComputers && !websiteProject && !plainChat && (
    <button title={translate("myComputers")} className="nav-button" onClick={onComputers}>
      <WorkbenchIcon name="computer" />
      <span>{translate("myComputers")}</span>
    </button>
  );
  const tools = (
    <>
      <button title={translate("files")} {...page(view === "files")} onClick={onFiles}>
        <WorkbenchIcon name="folder" />
        <span>{translate("files")}</span>
      </button>
      <button title="Skills" {...page(skillsActive)} onClick={() => onSettings("skills")}>
        <WorkbenchIcon name="skills" />
        <span>Skills</span>
      </button>
      <button
        title={translate("panels")}
        {...page(view === "panels" || view === "panel")}
        onClick={onPanels}
      >
        <WorkbenchIcon name="panels" />
        <span>{translate("panels")}</span>
      </button>
    </>
  );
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
  const website = plainChat || websiteComputer;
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
  return (
    <nav className="workbench-nav" aria-label={translate("primaryNavigation")}>
      {web && search}
      {onHome && (
        <button title={translate("workspaceHome")} {...page(view === "home")} onClick={onHome}>
          <WorkbenchIcon name={web ? "grid" : "home"} />
          <span>{translate("workspaceHome")}</span>
        </button>
      )}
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
      {terminal ? (
        <button
          title={translate("terminal")}
          {...page(view === "terminal")}
          onClick={() => onNavigate("terminal")}
        >
          <WorkbenchIcon name="terminal" />
          <span>{translate("terminal")}</span>
        </button>
      ) : null}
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
          {websiteComputer ? (
            <div className="cloud-project-tools">{tools}</div>
          ) : plainChat || websiteProject ? (
            onBackToProjects && <div className="cloud-project-tools">{tools}</div>
          ) : (
            tools
          )}
          <button
            title={translate("settings")}
            {...page(settingsNavActive)}
            onClick={() => onSettings("overview")}
          >
            <WorkbenchIcon name="settings" />
            <span>{translate("settings")}</span>
          </button>
        </>
      ) : null}
    </nav>
  );
}
