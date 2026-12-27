import type { PanelStartupTarget } from "../../shared/panel-apps";
import { PanelConsoleButton } from "../extensions/PanelConsoleButton";
import { PanelServiceControls } from "../extensions/PanelServiceControls";
import { PanelStartupToggle } from "./PanelStartupToggle";

/** One set of project controls shared by Extensions and the dock's launcher. */
export function PanelStartupSettings({
  title,
  services,
  hasConsole,
  projectPath,
  appId,
  revision,
}: PanelStartupTarget & { title: string; services: string[]; hasConsole?: boolean }) {
  const target = { projectPath, appId, revision };
  return (
    <div key={JSON.stringify([projectPath, appId, revision])}>
      <PanelStartupToggle projectPath={projectPath} appId={appId} title={title} />
      {hasConsole && <PanelConsoleButton {...target} />}
      {services.map((name) => (
        <PanelServiceControls key={name} {...target} name={name} />
      ))}
    </div>
  );
}
