import type { PanelStartupTarget } from "../../shared/panel-apps";
import { PanelConsoleButton } from "../extensions/PanelConsoleButton";
import { PanelServiceControls } from "../extensions/PanelServiceControls";
import { PanelStartupToggle } from "./PanelStartupToggle";
import { PanelDesktopConsoleToggle } from "./PanelDesktopConsoleToggle";

/** One set of project controls shared by Extensions and the dock's launcher. */
export function PanelStartupSettings({
  title,
  services,
  hasConsole,
  packageDigest,
  version,
  projectPath,
  appId,
  revision,
}: PanelStartupTarget & {
  title: string;
  services: string[];
  hasConsole?: boolean;
  packageDigest?: string;
  version?: string;
}) {
  const target = { projectPath, appId, revision };
  return (
    <div key={JSON.stringify([projectPath, appId, revision])}>
      <PanelStartupToggle projectPath={projectPath} appId={appId} title={title} />
      {hasConsole && packageDigest && version && (
        <PanelDesktopConsoleToggle
          key={packageDigest}
          projectPath={projectPath}
          appId={appId}
          title={title}
          packageDigest={packageDigest}
          version={version}
        />
      )}
      {hasConsole && <PanelConsoleButton {...target} />}
      {services.map((name) => (
        <PanelServiceControls key={name} {...target} name={name} />
      ))}
    </div>
  );
}
