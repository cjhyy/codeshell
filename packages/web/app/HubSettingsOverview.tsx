import { connectionModelLabel, type HubConfiguration } from "./configuration.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import type { WorkspaceSettingsSection } from "./website-routes.js";

export function HubSettingsOverview({
  host,
  configuration,
  onSectionChange,
  onOpenActivity,
  onOpenLinks,
}: {
  host: "hub" | "desktop";
  configuration: HubConfiguration;
  onSectionChange?: (section: WorkspaceSettingsSection) => void;
  onOpenActivity?: () => void;
  onOpenLinks?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const current = configuration.connections.find((item) => item.id === configuration.defaults.text);
  const enabledSkills = configuration.skills.filter((skill) => skill.enabled).length;
  const select = (section: WorkspaceSettingsSection) =>
    onSectionChange ? () => onSectionChange(section) : undefined;
  const rows: { key: string; title: string; summary: string; icon: string; open?: () => void }[] = [
    {
      key: "appearance",
      open: select("appearance"),
      title: translate("appearance"),
      summary: translate("manageThemeChoicesDescription"),
      icon: "◐",
    },
    {
      key: "shortcuts",
      open: select("shortcuts"),
      title: translate("shortcuts"),
      summary: translate("manageShortcutSettingsSummary"),
      icon: "⌨",
    },
    {
      key: "models",
      open: select("models"),
      title: translate("manageModelsAndConnections"),
      summary: current
        ? [
            connectionModelLabel(configuration, current),
            configuration.catalog.find((item) => item.id === current.catalogId)?.displayName ??
              current.id,
          ].join(" · ")
        : translate("manageDefaultModelMissing"),
      icon: "◈",
    },
    {
      key: "skills",
      open: select("skills"),
      title: "Skills",
      summary: translate("manageSkillsOverviewCount", {
        0: configuration.skills.length,
        1: enabledSkills,
      }),
      icon: "✧",
    },
    {
      key: "mcp",
      open: select("mcp"),
      title: translate("manageMcpTools"),
      summary: translate("manageConfiguredMcpCount", { 0: configuration.mcpServers.length }),
      icon: "⌘",
    },
    ...(onOpenLinks
      ? [
          {
            key: "links",
            open: onOpenLinks,
            title: translate("manageLinkConnections"),
            summary: translate("manageLinkOverviewDescription"),
            icon: "∞",
          },
        ]
      : []),
    {
      key: "activity",
      open: onOpenActivity,
      title: translate("executionTraces"),
      summary: translate("manageExecutionTracesDescription"),
      icon: "◷",
    },
  ];
  return (
    <>
      <div className="config-workspace-card">
        <span className="config-workspace-icon" aria-hidden="true">
          ▱
        </span>
        <div>
          <strong>{translate("manageCurrentWorkspace")}</strong>
          <code>{configuration.workspace.path}</code>
          <p>
            {host === "desktop"
              ? translate("manageDesktopExecutionDetails")
              : translate("manageServerExecutionDetails")}
          </p>
        </div>
        <span className="config-badge">
          {host === "desktop"
            ? translate("manageDesktopWorkspace")
            : translate("manageServerWorkspace")}
        </span>
      </div>
      <h2 className="config-section-title">{translate("manageWorkspaceConfiguration")}</h2>
      <div className="config-card config-overview-list">
        {rows.map((row) => {
          const content = (
            <>
              <span className="config-row-icon" aria-hidden="true">
                {row.icon}
              </span>
              <span className="config-row-copy">
                <strong>{row.title}</strong>
                <span>{row.summary}</span>
              </span>
              {row.open && (
                <span className="config-chevron" aria-hidden="true">
                  ›
                </span>
              )}
            </>
          );
          return row.open ? (
            <button className="config-overview-row" key={row.key} onClick={row.open}>
              {content}
            </button>
          ) : (
            <div className="config-overview-row" key={row.key}>
              {content}
            </div>
          );
        })}
      </div>
      <div className="config-explanation">
        <h2>{translate("manageWorkspaceAndExecution")}</h2>
        <p>
          {host === "desktop"
            ? translate("manageDesktopSharedConfiguration")
            : translate("manageServerSharedConfiguration")}
        </p>
        <p>
          {host === "desktop"
            ? translate("manageDesktopProjectSettings")
            : translate("manageServerProjectSettings")}
        </p>
      </div>
    </>
  );
}
