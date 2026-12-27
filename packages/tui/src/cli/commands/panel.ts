import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { realpath } from "node:fs/promises";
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
import {
  panelStartupApproval,
  panelWorkspaceIdentity,
  readPanelStartup,
  writePanelStartup,
  type PanelStartupSelection,
} from "@cjhyy/code-shell-core/internal";

// Only messages written by this command may bypass the fatal error handler.
// In particular, don't echo a supplied ID, path or arbitrary package error.
class PanelUsageError extends Error {}

async function panelAction(action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof PanelUsageError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function projectDirectory(directory: string) {
  try {
    const workspace = await realpath(directory);
    const identity = await panelWorkspaceIdentity(workspace);
    return { workspace, identity };
  } catch (cause) {
    throw new PanelUsageError(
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
async function catalog(directory: string, id?: string) {
  if (id !== undefined) {
    try {
      assertSafePanelAppId(id);
    } catch (cause) {
      throw new PanelUsageError("Invalid panel ID. Run code-shell panel list.", { cause });
    }
  }
  const { workspace, identity } = await projectDirectory(directory);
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

/** Never write control sequences from a package label or path to the terminal. */
function label(value: string) {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
}

async function list(options: { project?: string; json?: boolean }) {
  const { panelConsoleEntry } = await import("@cjhyy/code-shell-server/panels");
  const { apps, workspace, issues } = await catalog(options.project ?? process.cwd());
  const panels = apps.map(({ id, version, installPath }) => ({
    id,
    version,
    console: Boolean(panelConsoleEntry(installPath)),
  }));
  if (options.json) {
    console.log(
      JSON.stringify({ project: workspace, panels, ...(issues.length ? { issues } : {}) }),
    );
    return;
  }
  if (!panels.length && !issues.length)
    console.log("No Panel Apps are enabled for this project. Bind one in Extensions → Panel Apps.");
  for (const issue of issues)
    console.log(
      issue.id + "\tpackage unavailable — review the installation in Extensions → Panel Apps.",
    );
  for (const app of panels)
    console.log(
      [
        app.id,
        label(app.version),
        app.console ? "code-shell panel console " + app.id : "no CLI",
      ].join("\t"),
    );
  const result = await inspectStartup(workspace);
  if (result.state !== "off") console.log("Startup: " + describeStartup(result));
  else if (panels.some((app) => app.console))
    console.log(
      "Choose with code-shell panel console. Set a default with code-shell panel startup --choose.",
    );
}

async function chooseConsole(directory: string, mode: "open" | "startup" = "open") {
  const configuring = mode === "startup";
  if (!process.stdin.isTTY || !process.stderr.isTTY || !process.stdout.isTTY)
    throw new PanelUsageError(
      configuring
        ? "For redirected input or output, use code-shell panel startup <app-id> or --off."
        : "For redirected input or output, use code-shell panel console <app-id>.",
    );
  const { createInterface } = await import("node:readline");
  const { panelConsoleEntry } = await import("@cjhyy/code-shell-server/panels");
  const { apps, workspace, root, identity } = await catalog(directory);
  const choices = apps.filter((app) => app.packageDigest && panelConsoleEntry(app.installPath));
  if (!choices.length && !configuring)
    throw new PanelUsageError(
      "No interactive Panel Apps in this project. Run code-shell panel list.",
    );
  let previous: PanelStartupSelection | null = null;
  if (configuring) {
    try {
      previous = readPanelStartup(workspace) ?? null;
    } catch {
      throw new PanelUsageError("Invalid preference. Reset with code-shell panel startup --off.");
    }
    console.error(
      "Choose what interactive code-shell will open with local user permissions in " +
        label(workspace),
    );
    console.error(
      "Saved choice: " + (previous ? previous.appId + " " + previous.version : "Normal chat"),
    );
    console.error("  0. Normal chat (turn off panel startup)");
  } else {
    console.error("Open a panel with local user permissions in " + label(workspace));
  }
  for (const [index, app] of choices.entries())
    console.error(
      `  ${index + 1}. ${label(app.title.default)}  ·  ${app.id}  ${label(app.version)}`,
    );
  const menu = createInterface({
    input: process.stdin,
    output: process.stderr,
    prompt: "Number or panel ID (Enter to cancel): ",
    completer: (text) => [choices.map((app) => app.id).filter((id) => id.startsWith(text)), text],
  });
  let selected: (typeof choices)[number] | undefined;
  let clear = false;
  let cancelled = false;
  menu.once("SIGINT", () => {
    cancelled = true;
    menu.close();
    process.exitCode = 130;
  });
  try {
    menu.prompt();
    for await (const answer of menu) {
      const text = answer.trim();
      if (!text || cancelled) return;
      if (configuring && text === "0") {
        clear = true;
        break;
      }
      selected = choices.find((app, index) => text === app.id || text === String(index + 1));
      if (selected) break;
      console.error("Choose a listed number or panel ID.");
      menu.prompt();
    }
  } finally {
    menu.close();
  }
  if (cancelled) return;
  if (clear) {
    const current = await projectDirectory(directory);
    if (current.workspace !== workspace || current.identity !== identity)
      throw new PanelUsageError("Project changed. Select the panel again.");
    saveStartup(workspace, null, previous);
    return;
  }
  if (!selected?.packageDigest) return;
  // Browsing can take arbitrarily long. Check both the binding and the exact
  // package the user saw before handing the terminal to anything executable.
  const expected = panelStartupApproval(
    workspace,
    root,
    identity,
    selected.id,
    selected.version,
    selected.packageDigest,
  );
  const prepared = await prepareConsole(selected.id, directory);
  if (expected !== prepared.selection.approval)
    throw new PanelUsageError("Project or package changed. Select the panel again.");
  if (!configuring) return prepared;
  saveStartup(workspace, prepared.selection, previous);
}

/** Project settings can deny access but cannot choose a startup command or its arguments. */
async function prepareConsole(id: string, directory: string) {
  const { panelConsoleEntry, panelProcessEnvironment, resolvePanelExecutable } =
    await import("@cjhyy/code-shell-server/panels");
  const { apps, workspace, root, identity } = await catalog(directory, id);
  const selected = apps.find((app) => app.id === id);
  if (!selected?.packageDigest)
    throw new PanelUsageError(
      "Panel unavailable. Check the project binding in Extensions → Panel Apps, then run code-shell panel list.",
    );
  // Start the immutable reviewed snapshot. Never follow a mutable source checkout or a replacement version.
  const snapshot = await resolvePanelAppPackage(id, selected.packageDigest);
  const entry = panelConsoleEntry(snapshot.installPath);
  if (!entry || snapshot.version !== selected.version)
    throw new PanelUsageError("The selected package does not provide an interactive CLI.");
  const env = panelProcessEnvironment(process.env);
  const node = process.versions.bun
    ? await resolvePanelExecutable("node", { env })
    : process.execPath;
  if (!node) throw new PanelUsageError("Node.js is required for Panel consoles.");
  const current = await catalog(directory, id);
  if (
    current.identity !== identity ||
    current.root !== root ||
    current.workspace !== workspace ||
    current.apps[0]?.packageDigest !== selected.packageDigest
  )
    throw new PanelUsageError("Project selection changed. Run code-shell panel list again.");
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
  return { node, workspace, entry, env, selection };
}

type PreparedConsole = Awaited<ReturnType<typeof prepareConsole>>;

async function openConsole(directory: string, initial?: PreparedConsole) {
  let prepared = initial ?? (await chooseConsole(directory));
  while (prepared && (await runConsole(prepared))) {
    // A switch is always a fresh user selection in this project. Never reuse
    // the previous package list, preferences or a panel-provided target.
    prepared = await chooseConsole(prepared.workspace);
  }
}

async function runConsole({ node, workspace, entry, env }: PreparedConsole) {
  const interactive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
  const child = spawn(node, ["--", entry, "--project", workspace], {
    cwd: workspace,
    stdio: interactive ? ["inherit", "inherit", "inherit", "pipe"] : "inherit",
    shell: false,
    env: interactive ? { ...env, CODESHELL_PANEL_PICKER: "fd3-v1" } : env,
  });
  // Only a single '?' on this private descriptor requests the picker. Never
  // parse console output, reserve exit codes, or buffer arbitrary messages.
  let request = "";
  const control = child.stdio[3];
  control?.on("data", (chunk: Buffer) => {
    request = !request && chunk.length === 1 && chunk[0] === 0x3f ? "picker" : "invalid";
  });
  control?.on("error", () => {
    request = "invalid";
  });
  // A supervisor may signal only the parent PID, leaving a blocking spawn's
  // child alive. Forward only to this foreground process and await its cleanup.
  let stopping = false;
  const forward = (signal: NodeJS.Signals) => {
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, forward);
  try {
    await once(child, "close");
    process.exitCode =
      child.exitCode ?? (child.signalCode ? 128 + constants.signals[child.signalCode] : 1);
    return !stopping && child.exitCode === 0 && request === "picker";
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

// Both the status command and a bare invocation must verify the same selection.
// Never include the prepared process environment in CLI output.
async function inspectStartup(workspace: string) {
  let saved: PanelStartupSelection | undefined;
  try {
    saved = readPanelStartup(workspace);
  } catch {
    return { state: "invalid" } as const;
  }
  if (!saved) return { state: "off" } as const;
  const selection = { appId: saved.appId, version: saved.version };
  try {
    const prepared = await prepareConsole(saved.appId, workspace);
    const live = readPanelStartup(workspace);
    if (
      live?.approval !== saved.approval ||
      live.appId !== saved.appId ||
      live.version !== saved.version ||
      prepared.selection.approval !== saved.approval ||
      prepared.selection.version !== saved.version
    )
      return { state: "needs-review", ...selection } as const;
    return { state: "ready", ...selection, prepared } as const;
  } catch {
    return { state: "unavailable", ...selection } as const;
  }
}

type StartupResult = Awaited<ReturnType<typeof inspectStartup>>;

function describeStartup(result: StartupResult) {
  const reset = "code-shell panel startup --off";
  if (result.state === "off") return "off";
  if (result.state === "invalid") return "Invalid preference. Reset with " + reset + ".";
  const label = result.appId + " " + result.version;
  if (result.state === "ready") return label + " (ready). Reset with " + reset + ".";
  if (result.state === "needs-review")
    return (
      label + " (directory or package changed). Review and select again, or use " + reset + "."
    );
  return label + " (unavailable). Check code-shell panel list or use " + reset + ".";
}

function saveStartup(
  workspace: string,
  selection: PanelStartupSelection | null,
  previous?: PanelStartupSelection | null,
) {
  try {
    writePanelStartup(workspace, selection, previous);
  } catch (error) {
    if (error instanceof Error && error.message === "PANEL_STARTUP_CONFLICT")
      throw new PanelUsageError(
        "Startup preference changed. Run code-shell panel startup --choose again.",
        {
          cause: error,
        },
      );
    throw error;
  }
  if (!selection) {
    console.log("Panel console startup is off for this directory.");
    return;
  }
  console.log(
    "Interactive code-shell will open " +
      selection.appId +
      " " +
      selection.version +
      " in this directory. Use code-shell repl for chat or code-shell panel startup --off to reset.",
  );
}

async function startup(
  id: string | undefined,
  options: { project?: string; off?: boolean; json?: boolean; choose?: boolean },
) {
  const directory = options.project ?? process.cwd();
  if (options.choose) {
    if (id !== undefined || options.off || options.json)
      throw new PanelUsageError("Use --choose without an app id, --off or --json.");
    await chooseConsole(directory, "startup");
    return;
  }
  const { workspace } = await projectDirectory(directory);
  if (options.json && (options.off || id !== undefined))
    throw new PanelUsageError("Use --json to check status only.");
  if (options.off) {
    if (id !== undefined) throw new PanelUsageError("Choose an app id or --off.");
    return saveStartup(workspace, null);
  }
  if (id !== undefined)
    return saveStartup(workspace, (await prepareConsole(id, workspace)).selection);
  const result = await inspectStartup(workspace);
  if (!options.json) return console.log(describeStartup(result));
  const selected = "appId" in result ? { appId: result.appId, version: result.version } : {};
  console.log(JSON.stringify({ project: workspace, state: result.state, ...selected }));
}

/** Bare interactive invocation only. A failed check falls back to the normal CodeShell UI. */
export async function startPreferredPanel(): Promise<boolean> {
  if (
    process.argv.length !== 2 ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    !process.stderr.isTTY
  )
    return false;
  let result: StartupResult;
  try {
    result = await inspectStartup(await realpath(process.cwd()));
  } catch {
    return false;
  }
  if (result.state === "off") return false;
  if (result.state !== "ready") {
    console.error("Panel startup skipped. " + describeStartup(result));
    return false;
  }
  console.error(
    "Panel startup active. Use code-shell repl for chat or code-shell panel startup --off to reset.",
  );
  await panelAction(() => openConsole(result.prepared.workspace, result.prepared));
  return true;
}

export function createPanelCommand(): Command {
  const command = new Command("panel").description("Installed Panel Apps for this project");
  const target = (child: Command) =>
    child.option("--project <directory>", "Working directory (default: current directory)");
  target(command.command("list", { isDefault: true }))
    .description("List enabled Panel Apps and their interactive CLI availability")
    .option("--json", "Emit machine-readable JSON")
    .action((options) => panelAction(() => list(options)));
  target(command.command("console [app-id]"))
    .description("Choose or run a Panel App in your terminal with local user permissions")
    .action((id, options) =>
      panelAction(async () => {
        const directory = options.project ?? process.cwd();
        await openConsole(
          directory,
          id === undefined ? undefined : await prepareConsole(id, directory),
        );
      }),
    );
  target(command.command("startup [app-id]"))
    .description(
      "Show or select the interactive startup panel for this directory and installed version",
    )
    .option("--choose", "Pick a startup panel or normal chat interactively, without launching it")
    .option("--off", "Restore normal interactive CodeShell startup")
    .option("--json", "Show checked startup status as JSON without changing it")
    .action((id, options) => panelAction(() => startup(id, options)));
  return command;
}
