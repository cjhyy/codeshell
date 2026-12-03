import { Workbench } from "./Workbench.js";
import { useHubController } from "./useHubController.js";
import type { CloudAccountControlsProps } from "./CloudAccountControls.js";
import React from "react";
import type { WorkbenchNavigation } from "./workbench-types.js";

/** Hub authentication stays in AuthGate; hosts share the same browser view. */
export function App({
  onBackToProjects,
  projectName,
  cloudAccount,
  renderAccountControl,
  initialDraft,
  ...props
}: Parameters<typeof useHubController>[0] & {
  onBackToProjects?: () => void;
  projectName?: string;
  initialDraft?: string;
  cloudAccount?: CloudAccountControlsProps;
  renderAccountControl?: (navigation: WorkbenchNavigation) => React.ReactNode;
}) {
  const controller = useHubController(props);
  const draftTransferred = React.useRef(false);
  React.useLayoutEffect(() => {
    if (!initialDraft || draftTransferred.current) return;
    draftTransferred.current = true;
    controller.setDraft(initialDraft);
  }, [controller, initialDraft]);
  return (
    <Workbench
      controller={controller}
      onBackToProjects={onBackToProjects}
      projectName={projectName}
      cloudAccount={cloudAccount}
      renderAccountControl={renderAccountControl}
    />
  );
}
