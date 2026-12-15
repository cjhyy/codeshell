import type { MarketplaceChanges, PluginPackageOperations } from "./plugin-library.js";

/**
 * Plugin and marketplace writes a workbench sends on its own Host port. Each
 * was a plain Main forward with no review or native step of its own. Local
 * package preview/install, approvals and native decisions stay in Main.
 */
export const workbenchPluginEditNames = [
  "marketplace/add",
  "marketplace/addRecommended",
  "marketplace/remove",
  "marketplace/refresh",
  "marketplace/install",
  "marketplace/retry",
  "marketplace/uninstall",
  "marketplace/updatePlugin",
  "plugins/checkUpdate",
  "plugins/uninstallLocal",
] as const;
export type WorkbenchPluginEdit = (typeof workbenchPluginEditNames)[number];
export type WorkbenchPluginEdits = Pick<
  MarketplaceChanges & PluginPackageOperations,
  WorkbenchPluginEdit
>;

const names: ReadonlySet<string> = new Set(workbenchPluginEditNames);
export function isWorkbenchPluginEdit(name: string): name is WorkbenchPluginEdit {
  return names.has(name);
}
