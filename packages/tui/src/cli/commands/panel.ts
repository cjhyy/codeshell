import { spawnSync } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { Command } from "commander";
import {
  assertSafePanelAppId,
  inspectProjectPanelApps,
  isPanelAppBound,
  resolvePanelAppBindingPolicy,
  resolvePanelAppBindingProjectPath,
  resolvePanelAppPackage,
  SettingsManager,
} from "@cjhyy/code-shell-core";

function policyFor(root: string) {
  const settings = new SettingsManager(root, "full");
  const user = settings.getRawForScope("user", undefined, { strict: true });
  const project = settings.getRawForScope("project", root, { strict: true });
  return resolvePanelAppBindingPolicy(user, project, true);
}

/** Use the project's binding authority, but never redirect a worktree's operations to its parent. */
async function catalog(directory: string, id?: string) {
  if (id !== undefined) assertSafePanelAppId(id);
  const workspace = await realpath(directory);
  const directoryInfo = await stat(workspace, { bigint: true });
  if (!directoryInfo.isDirectory()) throw new Error("Select a project directory.");
  const identity = [directoryInfo.dev, directoryInfo.ino].join(":");
  const root = resolvePanelAppBindingProjectPath(workspace);
  const { apps } = await inspectProjectPanelApps(root, id);
  const policy = policyFor(root);
  return { workspace, root, identity, apps: apps.filter((app) => isPanelAppBound(app.id, policy)) };
}

async function list(options: { project?: string; json?: boolean }) {
  const { panelConsoleEntry } = await import("@cjhyy/code-shell-server/panels");
  const { apps, workspace } = await catalog(options.project ?? process.cwd());
  const panels = apps.map(({ id, version, installPath }) => ({
    id,
    version,
    console: Boolean(panelConsoleEntry(installPath)),
  }));
  if (options.json) {
    console.log(JSON.stringify({ project: workspace, panels }));
    return;
  }
  if (!panels.length) console.log("No Panel Apps are enabled for this project.");
  for (const app of panels)
    console.log(
      [app.id, app.version, app.console ? "code-shell panel console " + app.id : "no CLI"].join(
        "\t",
      ),
    );
}

/** Only this explicit operator command starts Node. Project settings cannot provide an executable or arguments. */
async function openConsole(id: string, options: { project?: string }) {
  const { panelConsoleEntry, panelProcessEnvironment, resolvePanelExecutable } =
    await import("@cjhyy/code-shell-server/panels");
  const directory = options.project ?? process.cwd();
  const { apps, workspace, root, identity } = await catalog(directory, id);
  const selected = apps.find((app) => app.id === id);
  if (!selected?.packageDigest)
    throw new Error(
      "Panel is unavailable or disabled for this project. Run code-shell panel list.",
    );
  // Start the immutable reviewed snapshot. Never follow a mutable source checkout or a replacement version.
  const snapshot = await resolvePanelAppPackage(id, selected.packageDigest);
  const entry = panelConsoleEntry(snapshot.installPath);
  if (!entry || snapshot.version !== selected.version)
    throw new Error("The selected package does not provide an interactive CLI.");
  const env = panelProcessEnvironment(process.env);
  const node = process.versions.bun
    ? await resolvePanelExecutable("node", { env })
    : process.execPath;
  if (!node) throw new Error("Node.js is required for Panel consoles.");
  const current = await catalog(directory, id);
  if (
    current.identity !== identity ||
    current.root !== root ||
    current.workspace !== workspace ||
    current.apps[0]?.packageDigest !== selected.packageDigest
  )
    throw new Error("Project selection changed. Run code-shell panel list again.");
  const child = spawnSync(node, ["--", entry, "--project", workspace], {
    cwd: workspace,
    stdio: "inherit",
    shell: false,
    env,
  });
  if (child.error) throw child.error;
  process.exitCode =
    child.status ?? (child.signal === "SIGINT" ? 130 : child.signal === "SIGTERM" ? 143 : 1);
}

export function createPanelCommand(): Command {
  const command = new Command("panel").description("Installed Panel Apps for this project");
  const target = (child: Command) =>
    child.option("--project <directory>", "Working directory (default: current directory)");
  target(command.command("list", { isDefault: true }))
    .description("List enabled Panel Apps and their interactive CLI availability")
    .option("--json", "Emit machine-readable JSON")
    .action(list);
  target(command.command("console <app-id>"))
    .description("Run the selected package in your terminal with your local user permissions")
    .action(openConsole);
  return command;
}
