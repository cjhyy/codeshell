import React from "react";
import type { CloudProjectTool } from "./CloudWorkbenchPage.js";
import type { HubSettingsSection } from "./HubSettings.js";
import type { CommandView } from "./WorkbenchCommands.js";
import type { WorkbenchController } from "./workbench-types.js";
import type { WorkbenchLocation, useWorkbenchNavigation } from "./useWorkbenchNavigation.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { WorkbenchNav, WorkspaceTools } from "./WorkbenchNav.js";

interface WorkspaceNavigationOptions {
  controller: WorkbenchController;
  currentController: React.RefObject<WorkbenchController>;
  navigation: ReturnType<typeof useWorkbenchNavigation>;
  view: WorkbenchLocation["view"];
  web: boolean;
  desktopHome: boolean;
  websiteComputer: boolean;
  websiteProject: boolean;
  sidebarOpen: boolean;
  bindingPending: string;
  computerName?: string;
  projectName?: string;
  onBackToProjects?: (tool?: CloudProjectTool) => void;
  onAccountSettings?: () => void;
  onChat?: () => void;
  onComputers?: () => void;
  closeMobileSidebar: () => void;
  confirmPanelReplacement: () => boolean;
  resetPanelEntry: () => void;
  openSettings: (section: HubSettingsSection) => void;
  openFiles: () => void;
  showPanel: () => void;
  showHome: () => void;
  newSessionButton: React.ReactNode;
  setCommandView: (view: CommandView) => void;
}

/** One set of actions for the rail, compact header and active Panel toolbar. */
export function useWorkspaceNavigation({
  controller,
  currentController,
  navigation,
  view,
  web,
  desktopHome,
  websiteComputer,
  websiteProject,
  sidebarOpen,
  bindingPending,
  computerName,
  projectName,
  onBackToProjects,
  onAccountSettings,
  onChat,
  onComputers,
  closeMobileSidebar,
  confirmPanelReplacement,
  resetPanelEntry,
  openSettings,
  openFiles,
  showPanel,
  showHome,
  newSessionButton,
  setCommandView,
}: WorkspaceNavigationOptions) {
  const { translate } = useWorkbenchLanguage();
  const { workspaceName, workspaceCwd, connection, workspaceApi: hub } = controller;
  const plainChat = controller.host === "cloud-chat";
  const { route, guard: requestNavigation, dirty: navigationDirty } = navigation;
  const settingsSection = route.section ?? "overview";
  const setView = (view: WorkbenchLocation["view"]) => navigation.navigate({ view });
  // Execution traces open from the settings overview, so they keep 设置 highlighted.
  const settingsNavActive =
    view === "activity" ||
    view === "links" ||
    (view === "settings" && settingsSection !== "skills");
  const projectTool = (tool?: CloudProjectTool) => {
    closeMobileSidebar();
    onBackToProjects?.(tool);
  };
  const activeTool: CloudProjectTool | undefined =
    view === "files"
      ? "files"
      : view === "panels" || view === "panel"
        ? "panels"
        : view === "settings" && settingsSection === "skills"
          ? "skills"
          : undefined;
  const toolPage = !!activeTool && view !== "panel" && (websiteComputer || websiteProject);
  const openTool = (tool: CloudProjectTool) => {
    if (plainChat) return projectTool(tool);
    if (tool === activeTool) {
      closeMobileSidebar();
      return;
    }
    if (tool === "skills") return openSettings("skills");
    if (tool === "files") return openFiles();
    showPanel();
  };
  const openChat = () =>
    requestNavigation(() => {
      setView("chat");
      closeMobileSidebar();
    });
  const selectWorkspace = (selected: string) => {
    if (!selected || selected === controller.selectedProjectId) return;
    requestNavigation(() => {
      const current = currentController.current;
      if (
        current.connection !== "open" ||
        current.uploadBusy ||
        !current.selectProject ||
        selected === current.selectedProjectId ||
        !current.projects?.some((project) => (project.id ?? project.path) === selected)
      )
        return;
      if (!confirmPanelReplacement()) return;
      resetPanelEntry();
      // Reset nested paths, previews and bindings before changing the Host target.
      if (activeTool === "files") navigation.replace({ view: "files", files: { folder: "" } });
      else if (activeTool === "panels") navigation.replace({ view: "panels" });
      else if (activeTool !== "skills") navigation.replace({ view: "chat" });
      current.selectProject(selected);
      closeMobileSidebar();
    });
  };
  const selectedProject = controller.projects?.find(
    (project) => (project.id ?? project.path) === controller.selectedProjectId,
  );
  const desktopProjectName =
    selectedProject?.name ?? (workspaceCwd ? workspaceName : translate("chooseWorkspaceProject"));
  const desktopProject =
    websiteComputer &&
    (controller.projects?.length && controller.selectProject ? (
      <label className="nav-button cloud-project-trigger desktop-project-trigger">
        <WorkbenchIcon name="folder" />
        <span>{desktopProjectName}</span>
        <WorkbenchIcon name="chevron" />
        <select
          aria-label={translate("switchToolProject")}
          value={controller.selectedProjectId ?? ""}
          disabled={connection !== "open" || !!bindingPending || controller.uploadBusy}
          onChange={(event) => selectWorkspace(event.currentTarget.value)}
        >
          {!selectedProject && (
            <option value={controller.selectedProjectId ?? ""} disabled>
              {desktopProjectName}
            </option>
          )}
          {controller.projects.map((project) => (
            <option key={project.id ?? project.path} value={project.id ?? project.path}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
    ) : (
      <div className="desktop-project-context" title={workspaceCwd ?? computerName}>
        <WorkbenchIcon name={workspaceCwd ? "folder" : "computer"} />
        <span>{workspaceCwd ? workspaceName : computerName || translate("desktop")}</span>
      </div>
    ));
  const primaryNavigation = (
    <WorkbenchNav
      web={web}
      onHome={desktopHome ? showHome : undefined}
      websiteComputer={websiteComputer}
      plainChat={plainChat}
      hub={!!hub}
      terminal={!!controller.terminal}
      view={view}
      activeTool={activeTool}
      desktopProject={desktopProject}
      settingsNavActive={settingsNavActive}
      projectName={projectName}
      newSessionButton={newSessionButton}
      onSearch={() => setCommandView("sessions")}
      onCommands={() => setCommandView("commands")}
      onBackToProjects={
        onBackToProjects &&
        (() => {
          // The inline selector leaves this workspace mounted. It applies the
          // leave guard when a different project is actually chosen.
          if (plainChat || (websiteProject && onChat)) return projectTool();
          const go = () => {
            if (confirmPanelReplacement()) projectTool();
          };
          if (navigationDirty || controller.hasUnsent || controller.uploadBusy)
            navigation.prompt(go);
          else go();
        })
      }
      onComputers={
        onComputers &&
        (() => {
          closeMobileSidebar();
          onComputers();
        })
      }
      onNavigate={(next) =>
        requestNavigation(() => {
          setView(next);
          closeMobileSidebar();
        })
      }
      onTool={openTool}
      onSettings={() => {
        if (plainChat && onAccountSettings) {
          closeMobileSidebar();
          onAccountSettings();
        } else openSettings("overview");
      }}
    />
  );

  const compactTitle =
    toolPage && !sidebarOpen ? (
      <div className="tool-project-context">
        {websiteComputer ? (
          desktopProject
        ) : (
          <button
            className="nav-button cloud-project-trigger"
            type="button"
            aria-haspopup="dialog"
            onClick={() => projectTool()}
          >
            <WorkbenchIcon name="folder" />
            <span>{projectName ?? workspaceName}</span>
            <WorkbenchIcon name="chevron" />
          </button>
        )}
      </div>
    ) : null;
  const toolControls = (
    <>
      {toolPage && !sidebarOpen && (
        <nav className="workspace-tool-switcher" aria-label={translate("workspaceTools")}>
          <button className="nav-button" onClick={openChat}>
            <WorkbenchIcon name="chat" />
            <span>{translate("conversation")}</span>
          </button>
          <WorkspaceTools active={activeTool} onOpen={openTool} />
        </nav>
      )}
      {hub &&
      (!websiteComputer || view === "panel") &&
      (view === "panels" || view === "panel") &&
      controller.selectProject &&
      controller.projects?.length ? (
        <label className="panel-project-switcher">
          <span>{translate("currentProject")}</span>
          <select
            aria-label={translate("choosePanelProject")}
            value={controller.selectedProjectId ?? ""}
            disabled={connection !== "open" || !!bindingPending || controller.uploadBusy}
            title={selectedProject?.name ?? workspaceName}
            onChange={(event) => selectWorkspace(event.currentTarget.value)}
          >
            {!selectedProject ? (
              <option value={controller.selectedProjectId ?? ""} disabled>
                {workspaceName}
              </option>
            ) : null}
            {controller.projects.map((project) => (
              <option key={project.id ?? project.path} value={project.id ?? project.path}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </>
  );
  const workspaceTitle =
    projectName ??
    selectedProject?.name ??
    (websiteComputer && !workspaceCwd ? computerName || translate("desktop") : workspaceName);
  return { primaryNavigation, compactTitle, toolControls, activeTool, toolPage, workspaceTitle };
}
