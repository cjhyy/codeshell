import React from "react";

const wideWorkbench = "(min-width: 1180px)";

function canDockPanel() {
  return window.matchMedia(wideWorkbench).matches;
}

function subscribe(onChange: () => void) {
  const media = window.matchMedia(wideWorkbench);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** `panel` identifies the opened Panel; each newly opened Panel starts docked. */
export function usePanelDock(visible: boolean, previewing: boolean, panel?: string) {
  const wide = React.useSyncExternalStore(subscribe, canDockPanel, () => false);
  const [expanded, setExpanded] = React.useState(false);
  const [shown, setShown] = React.useState(panel);
  if (shown !== panel) {
    // Adjust during render so the next Panel never paints with the previous expansion.
    setShown(panel);
    setExpanded(false);
  }
  const available = visible && wide && !previewing;
  return {
    available,
    docked: available && !(expanded && shown === panel),
    toggle: () => setExpanded((current) => !current),
  };
}
