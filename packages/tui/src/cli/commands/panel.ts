import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { realpath } from "node:fs/promises";
import { Command } from "commander";
import {
  desktopConsoleSelection,
  panelStartupApproval,
  quotePanelConsolePath,
  readPanelStartup,
  writePanelStartup,
} from "@cjhyy/code-shell-core/internal/panel-console";
import {
  inspectPanelConsoleProject as catalog,
  panelConsoleDirectory as projectDirectory,
  panelConsoleEntry,
  PanelConsoleUsageError as PanelUsageError,
  preparePanelConsole as prepareConsole,
} from "@cjhyy/code-shell-server/panels/console";

async function panelAction(action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof PanelUsageError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}

/** Never write control sequences from a package label or path to the terminal. */
function label(value: string) {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
}

// A pasted hint must address the same project as the original command.
// Keep the ordinary in-project form short. A path that cannot be represented
// safely gets directions instead of a command that would act on another cwd.
function projectHints(workspace?: string) {
  const directory =
    workspace && workspace !== process.cwd() ? quotePanelConsolePath(workspace) : "";
  if (directory === undefined) {
    const zh = chineseTerminal();
    const settings = zh ? "目标项目的面板设置" : "the target project's panel settings";
    return {
      menu: null,
      launch: () => (zh ? "请在目标项目中启动 CLI" : "Open the CLI in the target project"),
      list: settings,
      reset: settings,
      choose: settings,
    };
  }
  const hint = (action: string) =>
    "code-shell panel " + action + (directory ? " --project " + directory : "");
  return {
    menu: hint("console"),
    launch: (id: string) => hint("console " + id),
    list: hint("list"),
    reset: hint("startup --off"),
    choose: hint("startup --choose"),
  };
}

type ConsoleCatalog = Awaited<ReturnType<typeof catalog>>;

// A version label can survive a package replacement. Only mark a startup
// choice whose approval matches the exact installation in this menu.
function approvalFor(
  { workspace, root, identity }: ConsoleCatalog,
  app: ConsoleCatalog["apps"][number],
) {
  return (
    app.packageDigest &&
    panelStartupApproval(workspace, root, identity, app.id, app.version, app.packageDigest)
  );
}

async function list(options: { project?: string; json?: boolean }) {
  const project = await catalog(options.project ?? process.cwd());
  const { apps, workspace, issues } = project;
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
  const interactive = interactiveTerminal();
  const zh = chineseTerminal();
  if (interactive) console.log((zh ? "项目  " : "Project  ") + label(workspace));
  if (!panels.length && !issues.length)
    console.log(
      zh
        ? "当前项目没有已启用的面板。请在「扩展 → Panel Apps」中绑定。"
        : "No Panel Apps are enabled for this project. Bind one in Extensions → Panel Apps.",
    );
  for (const issue of issues)
    console.log(
      label(issue.id) +
        (zh
          ? "\t安装包不可用，请在「扩展 → Panel Apps」中检查。"
          : "\tpackage unavailable — review the installation in Extensions → Panel Apps."),
    );
  const result = await inspectStartup(workspace);
  const { menu, launch, choose } = projectHints(workspace);
  for (const [index, app] of panels.entries()) {
    const version = label(app.version);
    const command = app.console ? launch(app.id) : zh ? "无 CLI" : "no CLI";
    if (!interactive) {
      console.log([app.id, version, command].join("\t"));
      continue;
    }
    const installed = apps[index]!;
    const titles = installed.title;
    const title = label(titles[zh ? "zh-CN" : "en"] ?? titles.default);
    const saved =
      app.console &&
      result.state === "ready" &&
      result.appId === app.id &&
      result.version === app.version &&
      result.prepared.selection.approval === approvalFor(project, installed);
    const marker = saved ? (zh ? "  [启动页]" : "  [startup]") : "";
    console.log(`${title}  ·  ${app.id}  ${version}${marker}\n  ${command}`);
  }
  if (result.state !== "off")
    console.log((zh ? "终端启动页  " : "Startup: ") + describeStartup(result, workspace));
  else if (menu && panels.some((app) => app.console)) {
    console.log(
      zh
        ? `用 ${menu} 选择面板，或用 ${choose} 设置启动页。`
        : `Choose with ${menu}. Set a default with ${choose}.`,
    );
  }
}

// Only interactive UI follows the terminal locale. Piped output and JSON keep
// their existing contract and do not initialize a translation or agent runtime.
function interactiveTerminal() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY);
}

function chineseTerminal() {
  if (!interactiveTerminal()) return false;
  const locale =
    process.env.LC_ALL ||
    process.env.LC_MESSAGES ||
    process.env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale;
  return /^zh(?:[-_.@]|$)/i.test(locale);
}

type Choice = NonNullable<ReturnType<typeof readPanelStartup>>;

function noInteractivePanels(workspace: string, zh: boolean) {
  const { list } = projectHints(workspace);
  return zh
    ? `本项目还没有可用的面板 CLI。请用 ${list} 查看。`
    : `No interactive Panel Apps in this project. Check ${list}.`;
}

async function chooseConsole(directory: string, mode: "open" | "startup" | "welcome" = "open") {
  const configuring = mode === "startup";
  const welcome = mode === "welcome";
  if (!interactiveTerminal())
    throw new PanelUsageError(
      configuring
        ? "For redirected input or output, use code-shell panel startup <app-id> or --off."
        : "For redirected input or output, use code-shell panel console <app-id>.",
    );
  const { createInterface } = await import("node:readline");
  const zh = chineseTerminal();
  const project = await catalog(directory);
  const { apps, workspace, identity } = project;
  const choices = apps.filter((app) => app.packageDigest && panelConsoleEntry(app.installPath));
  if (!choices.length && welcome) return "chat" as const;
  const resetOnly = !choices.length;
  if (resetOnly && !configuring) throw new PanelUsageError(noInteractivePanels(workspace, zh));
  let previous: Choice | null = null;
  let saved: (typeof choices)[number] | undefined;
  const menuName = zh ? "每次启动时选择" : "Ask at every launch";
  if (!welcome) {
    try {
      previous = readPanelStartup(workspace) ?? null;
    } catch {
      // A broken preference cannot block an explicit, one-time choice.
      if (configuring) {
        const { reset } = projectHints(workspace);
        throw new PanelUsageError(
          zh
            ? `启动设置无效。请用 ${reset} 恢复普通聊天。`
            : `Invalid preference. Reset with ${reset}.`,
        );
      }
    }
  }
  const selection = previous === "menu" ? null : previous;
  const installed = selection && choices.find((app) => app.id === selection.appId);
  if (
    selection &&
    installed &&
    selection.version === installed.version &&
    selection.approval === approvalFor(project, installed)
  )
    saved = installed;
  if (resetOnly) {
    console.error(noInteractivePanels(workspace, zh));
    if (!previous) return;
    console.error((zh ? "项目  " : "Project  ") + label(workspace));
    if (selection) console.error(zh ? "原面板已不可用。" : "Saved panel is no longer available.");
  } else if (configuring) {
    console.error(
      (zh
        ? "选择 code-shell 启动页，面板将以本机用户权限运行。项目 "
        : "Choose what interactive code-shell will open with local user permissions in ") +
        label(workspace),
    );
    console.error(
      (zh ? "原启动设置  " : "Saved choice: ") +
        (previous === "menu"
          ? menuName
          : previous
            ? previous.appId + " " + previous.version
            : zh
              ? "普通聊天"
              : "Normal chat"),
    );
    if (selection) {
      if (!installed) {
        console.error(
          zh
            ? "原面板已不可用，请检查项目绑定或选择其他启动页。"
            : "Saved panel is no longer available. Check project bindings or select another option.",
        );
      } else if (!saved) {
        console.error(
          zh
            ? "目录或安装包已更换。核对后重新选择才会自启动。"
            : "Directory or package changed. Review and select again to enable startup.",
        );
      }
    }
  } else {
    console.error(
      (zh ? "以本机用户权限打开面板。项目 " : "Open a panel with local user permissions in ") +
        label(workspace),
    );
  }
  // Searches never launch anything or renumber options. A number copied
  // from the full menu must never refer to a different package after filtering.
  const rows = choices.map((app, index) => ({ app, number: String(index + 1) }));
  const marker = configuring
    ? zh
      ? "  [已保存]"
      : "  [saved]"
    : zh
      ? "  [启动页]"
      : "  [startup]";
  const show = (query = "") => {
    const visible: typeof rows = [];
    const terms = query.match(/\S+/gu) ?? [];
    if (configuring) {
      console.error(
        (zh ? "  0. 普通聊天（关闭面板自启动）" : "  0. Normal chat (turn off panel startup)") +
          (previous ? "" : marker),
      );
      if (!resetOnly) console.error("  *. " + menuName + (previous === "menu" ? marker : ""));
    } else if (welcome) {
      console.error(zh ? "  0. 本次进入普通聊天" : "  0. Chat this time");
    }
    for (const row of rows) {
      const { app, number } = row;
      const preferred = app.title[zh ? "zh-CN" : "en"] ?? app.title.default;
      const version = label(app.version);
      const identity = (app.id + "\n" + version).toLowerCase();
      // All terms must be verifiable on the row shown to the user. A hidden
      // translation may supply the title, never a word from another row.
      const title = [preferred, ...Object.values(app.title)].find(
        (name) =>
          name &&
          terms.every((term) => identity.includes(term) || name.toLowerCase().includes(term)),
      );
      if (!title) continue;
      console.error(
        `  ${number}. ${label(title)}  ·  ${app.id}  ${version}${app === saved ? marker : ""}`,
      );
      visible.push(row);
    }
    if (query && !visible.length)
      console.error(
        zh ? "没有匹配的面板。输入 / 查看全部。" : "No matching panels. Type / to show all.",
      );
    return visible;
  };
  let visible = show();
  if (choices.length)
    console.error(
      zh
        ? "输入 /关键词 按名称、ID 或版本筛选，/ 查看全部。"
        : "Type /keyword to filter by name, ID or version, / to show all.",
    );
  const menu = createInterface({
    input: process.stdin,
    output: process.stderr,
    prompt: resetOnly
      ? zh
        ? "输入 0 恢复聊天（回车取消）> "
        : "0 to restore chat (Enter to cancel): "
      : welcome
        ? zh
          ? "序号或面板 ID（回车进入聊天）> "
          : "Number or panel ID (Enter for chat): "
        : zh
          ? "序号或面板 ID（回车取消）> "
          : "Number or panel ID (Enter to cancel): ",
    completer: (text) => [
      visible.map(({ app }) => app.id).filter((id) => id.startsWith(text)),
      text,
    ],
  });
  let selected: (typeof choices)[number] | undefined;
  let nonPanel: "menu" | "off" | undefined;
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
      if (cancelled) return;
      if (welcome && (!text || text === "0")) return "chat" as const;
      if (!text) return;
      if (configuring && (text === "0" || (!resetOnly && text === "*"))) {
        nonPanel = text === "0" ? "off" : "menu";
        break;
      }
      if (resetOnly) {
        menu.prompt();
        continue;
      }
      if (text.startsWith("/")) {
        visible = show(text.slice(1).trim().toLowerCase());
        menu.prompt();
        continue;
      }
      selected = visible.find(({ app, number }) => text === app.id || text === number)?.app;
      if (selected) break;
      console.error(zh ? "请选择列表中的序号或面板 ID。" : "Choose a listed number or panel ID.");
      menu.prompt();
    }
  } finally {
    menu.close();
  }
  if (cancelled) return;
  if (nonPanel) {
    const current = await projectDirectory(directory);
    if (current.workspace !== workspace || current.identity !== identity)
      throw new PanelUsageError(
        zh ? "项目已更换，请重新选择。" : "Project changed. Select the panel again.",
      );
    saveStartup(workspace, nonPanel === "off" ? null : "menu", previous);
    return;
  }
  if (!selected?.packageDigest) return;
  // Browsing can take arbitrarily long. Check both the binding and the exact
  // package the user saw before handing the terminal to anything executable.
  const expected = approvalFor(project, selected);
  const prepared = await prepareConsole(selected.id, directory);
  if (expected !== prepared.selection.approval)
    throw new PanelUsageError(
      zh
        ? "项目或安装包已更换，请重新选择。"
        : "Project or package changed. Select the panel again.",
    );
  if (!configuring) return prepared;
  saveStartup(workspace, prepared.selection, previous);
}

type PreparedConsole = Awaited<ReturnType<typeof prepareConsole>>;

async function openConsole(directory: string, initial?: PreparedConsole) {
  let prepared = initial ?? (await chooseConsole(directory));
  while (prepared && prepared !== "chat" && (await runConsole(prepared))) {
    // A switch is always a fresh user selection in this project. Never reuse
    // the previous package list, preferences or a panel-provided target.
    prepared = await chooseConsole(prepared.workspace);
  }
}

async function runConsole({ node, workspace, entry, env }: PreparedConsole) {
  const interactive = interactiveTerminal();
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
    // In the foreground group the terminal already delivered Ctrl+C to the child.
    if (interactive && signal === "SIGINT") return;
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
  let saved: Choice | undefined;
  try {
    saved = readPanelStartup(workspace);
  } catch {
    return { state: "invalid" } as const;
  }
  if (!saved) return { state: "off" } as const;
  if (saved === "menu") return { state: "menu", workspace } as const;
  const selection = { appId: saved.appId, version: saved.version };
  try {
    const prepared = await prepareConsole(saved.appId, workspace);
    const live = readPanelStartup(workspace);
    if (
      live === "menu" ||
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

function describeStartup(result: StartupResult, workspace?: string) {
  const { reset, list } = projectHints(workspace);
  if (chineseTerminal()) {
    if (result.state === "off") return "普通聊天（面板自启动已关闭）。";
    if (result.state === "menu") return `每次启动时选择。用 ${reset} 恢复普通聊天。`;
    if (result.state === "invalid") return `启动设置无效，请用 ${reset} 重置。`;
    const panel = result.appId + " " + result.version;
    if (result.state === "ready") return `${panel} 已就绪。用 ${reset} 关闭自启动。`;
    if (result.state === "needs-review")
      return `${panel} 的目录或安装包已更换，请核对后重新选择，或用 ${reset} 重置。`;
    return `${panel} 不可用，请用 ${list} 检查，或用 ${reset} 重置。`;
  }
  if (result.state === "off") return "off";
  if (result.state === "menu") return "Ask at every launch. Reset with " + reset + ".";
  if (result.state === "invalid") return "Invalid preference. Reset with " + reset + ".";
  const label = result.appId + " " + result.version;
  if (result.state === "ready") return label + " (ready). Reset with " + reset + ".";
  if (result.state === "needs-review")
    return (
      label + " (directory or package changed). Review and select again, or use " + reset + "."
    );
  return label + " (unavailable). Check " + list + " or use " + reset + ".";
}

function saveStartup(workspace: string, selection: Choice | null, previous?: Choice | null) {
  try {
    writePanelStartup(workspace, selection, previous);
  } catch (error) {
    if (error instanceof Error && error.message === "PANEL_STARTUP_CONFLICT") {
      const { choose } = projectHints(workspace);
      throw new PanelUsageError(
        chineseTerminal()
          ? `启动设置已更改，请用 ${choose} 重新选择。`
          : `Startup preference changed. Select again with ${choose}.`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
  const { reset } = projectHints(workspace);
  if (selection === "menu") {
    console.log(
      chineseTerminal()
        ? `在 ${label(workspace)} 运行 code-shell 时会先显示面板菜单，按回车进入聊天。用 ${reset} 关闭菜单。`
        : `Interactive code-shell will ask at every launch in ${label(workspace)}. Press Enter for chat or use ${reset} to reset.`,
    );
    return;
  }
  if (chineseTerminal()) {
    const directory = label(workspace);
    console.log(
      selection
        ? `在 ${directory} 运行 code-shell 将打开 ${selection.appId} ${selection.version}。用 code-shell repl 临时进入聊天，用 ${reset} 关闭自启动。`
        : `${directory} 已恢复普通聊天。`,
    );
    return;
  }
  if (!selection) {
    console.log("Panel console startup is off for " + label(workspace) + ".");
    return;
  }
  console.log(
    "Interactive code-shell will open " +
      selection.appId +
      " " +
      selection.version +
      " in " +
      label(workspace) +
      `. Use code-shell repl for chat or ${reset} to reset.`,
  );
}

// Only inspect bound packages. A desktop setting is independent of the
// foreground startup choice and never grants permission to start a PTY here.
async function desktopState(
  project: ConsoleCatalog,
  app: ConsoleCatalog["apps"][number],
  hasConsole: boolean,
) {
  const { workspace } = project;
  let saved;
  try {
    saved = readPanelStartup(workspace, app.id);
  } catch {
    return "invalid";
  }
  if (saved === "menu") return "invalid";
  if (!hasConsole) return saved ? "unavailable" : undefined;
  if (!saved) return "off";
  try {
    const { selection } = await prepareConsole(app.id, workspace, app.packageDigest);
    const live = readPanelStartup(workspace, app.id);
    if (
      !live ||
      live === "menu" ||
      live.approval !== saved.approval ||
      live.version !== saved.version ||
      selection.version !== saved.version ||
      selection.approval !== approvalFor(project, app) ||
      desktopConsoleSelection(selection).approval !== saved.approval
    )
      return "needs-review";
    return "enabled";
  } catch {
    return "unavailable";
  }
}

async function desktopStartup(directory: string, json?: boolean) {
  const project = await catalog(directory);
  const states = {
    enabled: "已开启",
    off: "已关闭",
    "needs-review": "需重新确认",
    invalid: "设置损坏",
    unavailable: "不可用",
  };
  const panels: { id: string; version?: string; state: keyof typeof states }[] = [];
  let hasChoices = false;
  for (const app of project.apps) {
    const hasConsole = Boolean(panelConsoleEntry(app.installPath));
    hasChoices ||= hasConsole;
    const state = await desktopState(project, app, hasConsole);
    if (state) panels.push({ id: app.id, version: app.version, state });
  }
  for (const { id } of project.issues) panels.push({ id, state: "unavailable" });
  if (json) return console.log(JSON.stringify({ project: project.workspace, panels }));
  const zh = chineseTerminal();
  const total = panels.filter((row) => row.state === "enabled").length;
  console.log((zh ? "项目  " : "Project  ") + label(project.workspace));
  console.log(zh ? `桌面 CLI 自启动  已开启 ${total} 项` : `Desktop CLI startup  ${total} enabled`);
  for (const { id, version, state } of panels)
    console.log([label(id), label(version ?? "—"), zh ? states[state] : state].join("\t"));
  if (!hasChoices) {
    console.log(noInteractivePanels(project.workspace, zh));
    if (project.apps.length)
      console.log(
        zh
          ? "图形面板可在桌面端「＋ → 启动设置 → 打开」中设置。"
          : "For panel tabs, use + → Startup settings → Open in Desktop.",
      );
    return;
  }
  console.log(
    zh
      ? "在桌面端「＋ → 启动设置 → 运行 CLI」中修改。启动时仍需受信任的本地项目聊天。"
      : "Change in Desktop under + → Startup settings → Run CLI. Startup requires a trusted local project chat.",
  );
}

async function startup(
  id: string | undefined,
  options: {
    project?: string;
    off?: boolean;
    json?: boolean;
    choose?: boolean;
    menu?: boolean;
    desktop?: boolean;
  },
) {
  const directory = options.project ?? process.cwd();
  if (options.desktop) {
    if (id !== undefined || options.menu || options.choose || options.off)
      throw new PanelUsageError(
        "Use --desktop to check status only, without an app id, --choose, --menu or --off.",
      );
    return desktopStartup(directory, options.json);
  }
  if (options.menu) {
    if (id !== undefined || options.off || options.json || options.choose)
      throw new PanelUsageError("Use --menu without an app id, --choose, --off or --json.");
    return saveStartup((await projectDirectory(directory)).workspace, "menu");
  }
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
  if (!options.json) {
    if (interactiveTerminal())
      console.log((chineseTerminal() ? "项目  " : "Project  ") + label(workspace));
    return console.log(describeStartup(result, workspace));
  }
  const selected = "appId" in result ? { appId: result.appId, version: result.version } : {};
  console.log(JSON.stringify({ project: workspace, state: result.state, ...selected }));
}

/** Bare interactive invocation only. A failed check falls back to the normal CodeShell UI. */
export async function startPreferredPanel(): Promise<boolean> {
  if (process.argv.length !== 2 || !interactiveTerminal()) return false;
  let result: StartupResult;
  try {
    result = await inspectStartup(await realpath(process.cwd()));
  } catch {
    return false;
  }
  if (result.state === "off") return false;
  if (result.state === "menu") {
    let picked;
    try {
      picked = await chooseConsole(result.workspace, "welcome");
    } catch (error) {
      console.error(error instanceof PanelUsageError ? error.message : "Panel menu unavailable.");
      return false;
    }
    if (picked === "chat") return false;
    // EOF and Ctrl+C end the command, even when no selection was made.
    if (picked) await panelAction(() => openConsole(result.workspace, picked));
    return true;
  }
  if (result.state !== "ready") {
    console.error(
      (chineseTerminal() ? "已跳过面板自启动。" : "Panel startup skipped. ") +
        describeStartup(result),
    );
    return false;
  }
  console.error(
    chineseTerminal()
      ? "面板自启动已开启。用 code-shell repl 临时进入聊天，code-shell panel startup --off 关闭自启动。"
      : "Panel startup active. Use code-shell repl for chat or code-shell panel startup --off to reset.",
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
    .option("--desktop", "Check per-panel desktop CLI startup settings without changing them")
    .option("--choose", "Pick a startup panel or normal chat interactively, without launching it")
    .option("--menu", "Ask which panel to open at every interactive launch, with Enter for chat")
    .option("--off", "Restore normal interactive CodeShell startup")
    .option("--json", "Show checked startup status as JSON without changing it")
    .action((id, options) => panelAction(() => startup(id, options)));
  return command;
}
