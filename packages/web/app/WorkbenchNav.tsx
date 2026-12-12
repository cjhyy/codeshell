import React from "react";
import type { HubSettingsSection } from "./HubSettings.js";
import type { WorkbenchView } from "./website-routes.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";

/** Primary sidebar navigation. Navigation guards and dirty-state prompts stay with the caller. */
export function WorkbenchNav({
  plainChat,
  hub,
  taskMode,
  terminal,
  view,
  settingsSection,
  settingsNavActive,
  projectName,
  newSessionButton,
  onHome,
  onCommands,
  onChat,
  onBackToProjects,
  onComputers,
  onNavigate,
  onFiles,
  onSettings,
  onPanels,
}: {
  plainChat: boolean;
  hub: boolean;
  taskMode: boolean;
  terminal: boolean;
  view: WorkbenchView | "panel" | "home";
  onHome?: () => void;
  settingsSection: string;
  settingsNavActive: boolean;
  projectName?: string;
  newSessionButton: React.ReactNode;
  onCommands: () => void;
  onChat?: () => void;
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
  return (
    <nav className="workbench-nav" aria-label={translate("primaryNavigation")}>
      {onHome && (
        <button {...page(view === "home")} onClick={onHome}>
          <WorkbenchIcon name="home" />
          <span>{translate("workspaceHome")}</span>
        </button>
      )}
      <button
        type="button"
        className="nav-button"
        aria-haspopup="dialog"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={onCommands}
      >
        <WorkbenchIcon name="search" />
        <span>{translate("commandPalette")}</span>
      </button>
      {plainChat && newSessionButton}
      {!plainChat && onChat && (
        <button className="nav-button" onClick={onChat}>
          <WorkbenchIcon name="chat" />
          <span>{translate("backToChat")}</span>
        </button>
      )}
      {!plainChat && onBackToProjects ? (
        <button className="nav-button" title={projectName} onClick={onBackToProjects}>
          <WorkbenchIcon name="folder" />
          <span>{translate("backToProjects")}</span>
        </button>
      ) : null}
      {!plainChat && newSessionButton}
      {onComputers && (
        <button className="nav-button" onClick={onComputers}>
          <WorkbenchIcon name="computer" />
          <span>{translate("myComputers")}</span>
        </button>
      )}
      <button {...page(view === "chat")} onClick={() => onNavigate("chat")}>
        <WorkbenchIcon name="chat" />
        <span>{translate("conversation")}</span>
      </button>
      {terminal ? (
        <button {...page(view === "terminal")} onClick={() => onNavigate("terminal")}>
          <WorkbenchIcon name="terminal" />
          <span>{translate("terminal")}</span>
        </button>
      ) : null}
      {hub || plainChat ? (
        <>
          <button {...page(view === "history")} onClick={() => onNavigate("history")}>
            <WorkbenchIcon name="history" />
            <span>{plainChat && taskMode ? translate("taskHistory") : translate("history")}</span>
          </button>
          <button {...page(view === "files")} onClick={onFiles}>
            <WorkbenchIcon name="folder" />
            <span>{translate("files")}</span>
          </button>
          <button {...page(skillsActive)} onClick={() => onSettings("skills")}>
            <WorkbenchIcon name="skills" />
            <span>Skills</span>
          </button>
          <button {...page(view === "panels" || view === "panel")} onClick={onPanels}>
            <WorkbenchIcon name="panels" />
            <span>{translate("panels")}</span>
          </button>
          <button {...page(settingsNavActive)} onClick={() => onSettings("overview")}>
            <WorkbenchIcon name="settings" />
            <span>{translate("settings")}</span>
          </button>
        </>
      ) : null}
    </nav>
  );
}
