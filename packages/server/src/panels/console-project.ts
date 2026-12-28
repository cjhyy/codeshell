import { realpath } from "node:fs/promises";
import { delimiter, isAbsolute } from "node:path";
import {
  assertSafePanelAppId,
  inspectProjectPanelApps,
  isPanelAppBound,
  isProjectTrusted,
  resolvePanelAppBindingPolicy,
  resolvePanelAppBindingProjectPath,
  resolvePanelAppPackage,
  SettingsManager,
  panelStartupApproval,
  panelWorkspaceIdentity,
  type PanelStartupSelection,
} from "@cjhyy/code-shell-core/internal/panel-console";
import { panelConsoleEntry } from "./console-entry.js";
import { panelProcessEnvironment, resolvePanelExecutable } from "./process-environment.js";

// Only messages written by this service may bypass the fatal error handler.
// In particular, don't echo a supplied ID, path or arbitrary package error.
export class PanelConsoleUsageError extends Error {}

export async function panelConsoleDirectory(directory: string) {
  try {
    const workspace = await realpath(directory);
    const identity = await panelWorkspaceIdentity(workspace);
    return { workspace, identity };
  } catch (cause) {
    throw new PanelConsoleUsageError(
      "Project directory unavailable. Check --project and access permissions.",
      { cause },
    );
  }
}

function policyFor(root: string) {
  const settings = new SettingsManager(root, "full");
  const user = settings.getRawForScope("user", undefined, { strict: true });
  const project = settings.getRawForScope("project", root, { strict: true });
  return resolvePanelAppBindingPolicy(user, project, true);
}

/** Use the project's binding authority, but never redirect a worktree's operations to its parent. */
export async function inspectPanelConsoleProject(directory: string, id?: string) {
  if (id !== undefined) {
    try {
      assertSafePanelAppId(id);
    } catch (cause) {
      throw new PanelConsoleUsageError("Invalid panel ID. Run code-shell panel list.", { cause });
    }
  }
  const { workspace, identity } = await panelConsoleDirectory(directory);
  const root = resolvePanelAppBindingProjectPath(workspace);
  const { apps, issues } = await inspectProjectPanelApps(root, id);
  const policy = policyFor(root);
  const bound = (app: { id: string }) => isPanelAppBound(app.id, policy);
  return {
    workspace,
    root,
    identity,
    apps: apps.filter(bound),
    issues: issues.filter(bound).map(({ id, code }) => ({ id, code })),
  };
}

/** Project settings can deny access but cannot choose a startup command or its arguments. */
export async function preparePanelConsole(id: string, directory: string, expectedDigest?: string) {
  const { apps, workspace, root, identity } = await inspectPanelConsoleProject(directory, id);
  const selected = apps.find((app) => app.id === id);
  if (!selected?.packageDigest)
    throw new PanelConsoleUsageError(
      "Panel unavailable. Check the project binding in Extensions → Panel Apps, then run code-shell panel list." +
        // Its own binding does not count until the user trusts the project.
        (isProjectTrusted(root)
          ? ""
          : " This project is not trusted, so its own settings are not used: run code-shell trust there."),
    );
  if (expectedDigest !== undefined && selected.packageDigest !== expectedDigest)
    throw new PanelConsoleUsageError("Package changed. Select the panel again.");
  // Start the immutable reviewed snapshot. Never follow a mutable source checkout or a replacement version.
  const snapshot = await resolvePanelAppPackage(id, selected.packageDigest);
  const entry = panelConsoleEntry(snapshot.installPath);
  if (!entry || snapshot.version !== selected.version)
    throw new PanelConsoleUsageError("The selected package does not provide an interactive CLI.");
  const env = panelProcessEnvironment(process.env);
  // A terminal opened from Electron must use the Host's resolved Node PATH,
  // never the Electron executable or an executable relative to the project.
  env.PATH = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const node =
    process.versions.bun || process.versions.electron
      ? await resolvePanelExecutable("node", { env })
      : process.execPath;
  if (!node) throw new PanelConsoleUsageError("Node.js is required for Panel consoles.");
  const current = await inspectPanelConsoleProject(directory, id);
  if (
    current.identity !== identity ||
    current.root !== root ||
    current.workspace !== workspace ||
    current.apps[0]?.packageDigest !== selected.packageDigest
  )
    throw new PanelConsoleUsageError("Project selection changed. Run code-shell panel list again.");
  const selection: PanelStartupSelection = {
    appId: id,
    version: selected.version,
    approval: panelStartupApproval(
      workspace,
      root,
      identity,
      id,
      selected.version,
      selected.packageDigest,
    ),
  };
  return { node, workspace, root, entry, env, selection };
}
