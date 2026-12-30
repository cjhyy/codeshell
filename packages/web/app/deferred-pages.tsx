import { loadPage } from "./deferred-page.js";

// The public home, Link callback and sign-in can render before a workspace or
// account-management module is requested. Both Hub entry points share this loader.
export const loadProjectView = () => import("./App.js").then((module) => module.App);
export const App = loadPage(loadProjectView);
export const CloudChat = loadPage(() =>
  import("./CloudChat.js").then((module) => module.CloudChat),
);
export const AccountSettings = loadPage(() =>
  import("./AccountSettings.js").then((module) => module.AccountSettings),
);
export const AdminConsole = loadPage(() =>
  import("./AdminConsole.js").then((module) => module.AdminConsole),
);
