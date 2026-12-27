import {
  assertSafePanelAppId,
  panelWorkspaceIdentity,
  readPanelStartup,
  resolvePanelAppBindingProjectPath,
} from "@cjhyy/code-shell-core/internal/panel-console";
import { preparePanelConsole } from "@cjhyy/code-shell-server/panels/console";
import { businessArguments } from "../../main/desktop-host/business-read.js";
import { InvalidParams } from "../../main/desktop-host/server.js";
import { desktopConsoleSelection } from "../../main/desktop-console-selection.js";
import type { PtyStartOpts, PtyStartResult } from "../../main/pty-service.js";
import type { ExternalProjectTrust } from "./external-project-trust.js";

interface Authority {
  registered(path: string): Promise<string>;
  trust: ExternalProjectTrust;
  assertCurrent(): void;
  start(cwd: string, console: NonNullable<PtyStartOpts["panelConsole"]>): PtyStartResult;
}

/** A terminal launch uses the same reviewed snapshot and filtered environment
 * as the CLI, plus Desktop's registered project and current trust decision.
 * Restored tabs can only reconnect to the owner's already-running process. */
export async function startPanelTerminal(
  path: string,
  input: unknown,
  authority: Authority,
): Promise<PtyStartResult> {
  const { appId, packageDigest, startup } = businessArguments(input, [
    "appId",
    "packageDigest",
    "startup",
  ]);
  if (
    typeof appId !== "string" ||
    (startup !== undefined && (startup !== true || packageDigest === undefined)) ||
    (packageDigest !== undefined &&
      (typeof packageDigest !== "string" || !/^[a-f0-9]{64}$/.test(packageDigest)))
  )
    throw new InvalidParams("Invalid terminal panel selection");
  const denied = {
    ok: false,
    detail: "Panel console unavailable. Check project trust and installation.",
  } as const;
  const watches: ReturnType<ExternalProjectTrust["watch"]>[] = [];
  try {
    assertSafePanelAppId(appId);
    const cwd = await authority.registered(path);
    const root = resolvePanelAppBindingProjectPath(cwd);
    for (const directory of new Set([cwd, root])) watches.push(authority.trust.watch(directory));
    const grants = watches.map((watch) => watch.capture());
    // A directory may be replaced in place during trust checks or the last
    // registry read. Identical paths alone do not identify the same project.
    const identity = await panelWorkspaceIdentity(cwd);
    if (!(await Promise.all(grants.map((grant) => grant.trusted()))).every(Boolean)) return denied;
    authority.assertCurrent();
    const launch =
      packageDigest === undefined
        ? undefined
        : await preparePanelConsole(appId, cwd, packageDigest);
    if (
      (launch && (launch.workspace !== cwd || launch.root !== root)) ||
      (await authority.registered(path)) !== cwd ||
      (await panelWorkspaceIdentity(cwd)) !== identity ||
      resolvePanelAppBindingProjectPath(cwd) !== root
    )
      return denied;
    authority.assertCurrent();
    for (const grant of grants) grant.assertCurrent();
    // Re-read immediately before spawning. Revocation while the package or
    // project was being checked must win over a queued request.
    if (startup) {
      const saved = readPanelStartup(cwd, appId);
      if (
        !launch ||
        !saved ||
        saved === "menu" ||
        saved.version !== launch.selection.version ||
        saved.approval !== desktopConsoleSelection(launch.selection).approval
      )
        return denied;
    }
    return authority.start(
      cwd,
      launch
        ? { appId, start: { node: launch.node, entry: launch.entry, env: launch.env } }
        : { appId },
    );
  } catch {
    return denied;
  } finally {
    for (const watch of watches) watch.release();
  }
}
