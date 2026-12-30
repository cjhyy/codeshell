import { CloudProjectAccount, type AccountProject } from "./CloudProjectAccount.js";
import type { WorkbenchController } from "./workbench-types.js";
import { Workbench } from "./Workbench.js";
import { useHubController } from "./useHubController.js";
import type { CloudAccountControlsProps } from "./CloudAccountControls.js";
import type React from "react";
import type { WorkbenchNavigation } from "./workbench-types.js";

/** Hub authentication stays in AuthGate; hosts share the same browser view. */
export function App({
  onBackToProjects,
  onComputers,
  onChat,
  projectName,
  cloudAccount,
  renderAccountControl,
  accountProject,
  ...props
}: Parameters<typeof useHubController>[0] & {
  accountProject?: AccountProject;
  onComputers?: () => void;
  onChat?: () => void;
  onBackToProjects?: () => void;
  projectName?: string;
  cloudAccount?: CloudAccountControlsProps;
  renderAccountControl?: (navigation: WorkbenchNavigation) => React.ReactNode;
}) {
  const controller = useHubController(props);
  const render = (active: WorkbenchController) => (
    <Workbench
      controller={active}
      onBackToProjects={onBackToProjects}
      onComputers={onComputers}
      onChat={onChat}
      projectName={projectName}
      cloudAccount={cloudAccount}
      renderAccountControl={renderAccountControl}
    />
  );
  return accountProject ? (
    <CloudProjectAccount key={accountProject.id} project={accountProject} controller={controller}>
      {render}
    </CloudProjectAccount>
  ) : (
    render(controller)
  );
}
