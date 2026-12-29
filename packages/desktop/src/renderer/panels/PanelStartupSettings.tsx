import type { PanelStartupTarget } from "../../shared/panel-apps";
import { PanelConsoleButton } from "../extensions/PanelConsoleButton";
import { PanelServiceControls } from "../extensions/PanelServiceControls";
import { PanelPreloadToggle } from "./PanelPreloadToggle";
import { PanelStartupToggle } from "./PanelStartupToggle";
import { PanelDesktopConsoleToggle } from "./PanelDesktopConsoleToggle";

/** One set of project controls shared by Extensions and the dock's launcher. */
export function PanelStartupSettings({
  title,
  services,
  supportsPreload,
  hasConsole,
  onPickConsole,
  compact = false,
  packageDigest,
  version,
  projectPath,
  appId,
  revision,
}: PanelStartupTarget & {
  title: string;
  services: string[];
  supportsPreload?: boolean;
  hasConsole?: boolean;
  onPickConsole?: (appId: string) => void;
  compact?: boolean;
  packageDigest?: string;
  version?: string;
}) {
  const target = { projectPath, appId, revision };
  return (
    <div
      key={JSON.stringify([projectPath, appId, revision])}
      className={compact ? "contents" : undefined}
    >
      {!compact && supportsPreload && <PanelPreloadToggle {...target} title={title} />}
      <PanelStartupToggle projectPath={projectPath} appId={appId} title={title} compact={compact} />
      {hasConsole && packageDigest && version && (
        <PanelDesktopConsoleToggle
          key={packageDigest}
          compact={compact}
          projectPath={projectPath}
          appId={appId}
          title={title}
          packageDigest={packageDigest}
          version={version}
        />
      )}
      {!compact && hasConsole && (
        <PanelConsoleButton
          {...target}
          onPickConsole={version && packageDigest ? onPickConsole : undefined}
        />
      )}
      {!compact &&
        services.map((name) => <PanelServiceControls key={name} {...target} name={name} />)}
    </div>
  );
}
