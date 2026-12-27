import { createHash } from "node:crypto";
import {
  assertSafePanelAppId,
  inspectProjectPanelApps,
  resolvePanelAppBindingProjectPath,
  resolvePanelAppPackage,
} from "@cjhyy/code-shell-core";
import {
  panelStartupApproval,
  panelWorkspaceIdentity,
  readPanelStartupState,
  writePanelStartup,
  type PanelStartupSelection,
} from "@cjhyy/code-shell-core/internal";
import { hasPanelConsole } from "@cjhyy/code-shell-server/panels";
import type { PanelConsolePreference, PanelConsolePreferenceChange } from "../shared/panel-apps.js";

interface Authority {
  assertHost(): void;
  registered(path: string): Promise<string>;
  trusted(path: string): boolean;
  bound(root: string, appId: string): boolean;
}

/** Desktop selects a reviewed package only. No command, arguments or script are accepted. */
export async function panelConsolePreference(
  cwd: string,
  change: PanelConsolePreferenceChange | undefined,
  authority: Authority,
): Promise<PanelConsolePreference> {
  authority.assertHost();
  const workspace = await authority.registered(cwd);
  const root = resolvePanelAppBindingProjectPath(workspace);
  const identity = await panelWorkspaceIdentity(workspace);
  const authorize = (id?: string) => {
    authority.assertHost();
    if (
      !authority.trusted(workspace) ||
      !authority.trusted(root) ||
      (id && !authority.bound(root, id))
    )
      throw new Error("PANEL_STARTUP_UNAUTHORIZED");
  };
  authorize();
  const revision = (value: ReturnType<typeof readPanelStartupState>) =>
    createHash("sha256")
      .update(JSON.stringify([workspace, root, identity, value]))
      .digest("hex");
  const previous = readPanelStartupState(workspace);
  if (change !== undefined && (!change || change.expectedRevision !== revision(previous)))
    throw new Error("PANEL_STARTUP_CONFLICT");

  async function selection(appId: string, expectedDigest?: string): Promise<PanelStartupSelection> {
    assertSafePanelAppId(appId);
    authorize(appId);
    const inspected = await inspectProjectPanelApps(root, appId);
    const app = inspected.apps.find((item) => item.id === appId);
    if (
      !app?.packageDigest ||
      (expectedDigest !== undefined && app.packageDigest !== expectedDigest)
    )
      throw new Error("PANEL_STARTUP_PACKAGE_CHANGED");
    const snapshot = await resolvePanelAppPackage(appId, app.packageDigest);
    if (snapshot.version !== app.version || !(await hasPanelConsole(snapshot.installPath)))
      throw new Error("PANEL_STARTUP_UNAVAILABLE");
    return {
      appId,
      version: app.version,
      approval: panelStartupApproval(
        workspace,
        root,
        identity,
        appId,
        app.version,
        app.packageDigest,
      ),
    };
  }

  const damaged = previous !== null && "invalidRevision" in previous;
  let next = damaged ? null : previous;
  let current = false;
  if (change) {
    if (change.selection === null) next = null;
    else {
      if (damaged) throw new Error("PANEL_STARTUP_INVALID");
      const target = change.selection;
      if (
        !target ||
        typeof target.appId !== "string" ||
        typeof target.packageDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(target.packageDigest)
      )
        throw new Error("PANEL_STARTUP_INVALID");
      next = await selection(target.appId, target.packageDigest);
      current = true;
    }
  } else if (previous && !damaged) {
    const checked = await selection(previous.appId).catch(() => null);
    current = checked?.approval === previous.approval && checked.version === previous.version;
  }
  // Re-authorize after package inspection. A CLI change during the read must
  // also win over this window's stale write, checked again under the file lock.
  if (
    (await authority.registered(cwd)) !== workspace ||
    resolvePanelAppBindingProjectPath(workspace) !== root ||
    (await panelWorkspaceIdentity(workspace)) !== identity
  )
    throw new Error("PANEL_STARTUP_CONFLICT");
  authorize(change ? next?.appId : undefined);
  if (change) writePanelStartup(workspace, next, previous);
  else if (revision(readPanelStartupState(workspace)) !== revision(previous))
    throw new Error("PANEL_STARTUP_CONFLICT");
  return {
    revision: revision(change ? next : previous),
    ...(!change && damaged ? { needsReset: true } : {}),
    selection: next && { appId: next.appId, version: next.version, current },
  };
}
