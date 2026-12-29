import { loadPage } from "./deferred-page.js";

// The same workbench also serves plain cloud chat. Fetch project-only views when
// opened, without suspending the surrounding conversation, navigation or composer.
export const HubSettings = loadPage(() =>
  import("./HubSettings.js").then((module) => module.HubSettings),
);
export const HubFiles = loadPage(() => import("./HubFiles.js").then((module) => module.HubFiles));
export const HubModelTraces = loadPage(() =>
  import("./HubModelTraces.js").then((module) => module.HubModelTraces),
);
export const HubLinks = loadPage(() => import("./HubLinks.js").then((module) => module.HubLinks));
export const HubPanels = loadPage(() =>
  import("./HubPanels.js").then((module) => module.HubPanels),
);
export const PanelHost = loadPage(() =>
  import("./PanelHost.js").then((module) => module.PanelHost),
);
export const RemoteTerminal = loadPage(() =>
  import("./RemoteTerminal.js").then((module) => module.RemoteTerminal),
);
