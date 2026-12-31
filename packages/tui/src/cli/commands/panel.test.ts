import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installReviewedLocalPanelApp,
  panelAppPackageDir,
  previewLocalPanelApp,
} from "@cjhyy/code-shell-core";

const appId = "local-example";
const entry = fileURLToPath(new URL("../main.ts", import.meta.url));
const panel = new URL("./panel.ts", import.meta.url).href;
let previousHome: string | undefined;
let previousState: string | undefined;
let home: string;
let project: string;
let source: string;

async function install(version: string, consoleEntry = true, id = appId) {
  const input = { kind: "dir" as const, path: source };
  const manifest = {
    schemaVersion: 1,
    id,
    version,
    title:
      id === appId
        ? { default: "Local example" }
        : { default: "Another panel", "zh-CN": "演示面板" },
    entry: "app/index.html",
    permissions: [],
    icon: "panel",
    placement: "right-dock",
    singleton: true,
  };
  await writeFile(join(source, ".codeshell-panel/panel.json"), JSON.stringify(manifest));
  await writeFile(join(source, "app/index.html"), "example");
  if (consoleEntry) {
    await writeFile(
      join(source, "app/tools/console.mjs"),
      `
      import { readFileSync } from "node:fs";
      console.log(JSON.stringify({ version: ${JSON.stringify(version)}, args: process.argv.slice(2),
        cwd: process.cwd(), leaked: Boolean(process.env.OPENAI_API_KEY),
        input: readFileSync(0, "utf8") }));
    `,
    );
  }
  const preview = await previewLocalPanelApp(input);
  return installReviewedLocalPanelApp(input, preview.reviewToken, new Date().toISOString(), {
    overwrite: true,
  });
}

async function decideTrust(level: "trusted" | "untrusted") {
  await mkdir(join(home, ".code-shell/desktop"), { recursive: true });
  await writeFile(
    join(home, ".code-shell/desktop/trust.json"),
    JSON.stringify({ [project]: level }),
  );
}

function runCommand(...args: string[]) {
  const child = spawnSync(process.execPath, args, {
    env: { ...process.env, OPENAI_API_KEY: "fixture-must-not-reach-a-panel" },
    encoding: "utf8",
    input: "ops\n:quit\n",
    cwd: project,
    timeout: 15000,
  });
  if (child.error) throw child.error;
  return child;
}

// The first test exercises the full CLI. Repeated policy probes only load the subcommand.
function run(...args: string[]) {
  return runCommand(
    "-e",
    `import { createPanelCommand } from ${JSON.stringify(panel)};
     await createPanelCommand().parseAsync(${JSON.stringify(args)}, { from: "user" });`,
  );
}

// Simulate a terminal on pipes so the test can change the reviewed version
// while a user is deciding. The ordinary run() helper always uses real pipes.
function picker(args: string[] = ["console"], locale: NodeJS.ProcessEnv = {}) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `import { createPanelCommand } from ${JSON.stringify(panel)};
       for (const fd of [process.stdin, process.stdout, process.stderr])
         Object.defineProperty(fd, "isTTY", {value:true});
       await createPanelCommand().parseAsync(${JSON.stringify(args)}, { from: "user" });`,
    ],
    {
      cwd: project,
      timeout: 15000,
      stdio: "pipe",
      env: { ...process.env, LC_ALL: "", LC_MESSAGES: "", LANG: "en_US.UTF-8", ...locale },
    },
  );
  let stdout = "",
    stderr = "";
  let ready!: () => void;
  const menu = new Promise<void>((resolve) => (ready = resolve));
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (/Number or panel ID|序号或面板 ID|0 to restore chat|输入 0 恢复聊天/.test(stderr)) ready();
  });
  const result = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  return {
    child,
    menu: Promise.race([menu, result]),
    result,
    answer: (text: string) => child.stdin.end(text),
  };
}

function attemptStartup({
  args = [],
  interactive = true,
  input = "ops\n",
}: { args?: string[]; interactive?: boolean; input?: string } = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    import { startPreferredPanel } from ${JSON.stringify(panel)};
    process.argv = [process.execPath, "code-shell", ...${JSON.stringify(args)}];
    for (const fd of [process.stdin, process.stdout, process.stderr]) {
      Object.defineProperty(fd, "isTTY", {value: ${interactive}});
    }
    if (!await startPreferredPanel()) console.log("normal-startup");
  `,
    ],
    { cwd: project, encoding: "utf8", input, timeout: 15000 },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

beforeEach(async () => {
  previousHome = process.env.HOME;
  previousState = process.env.CODE_SHELL_HOME;
  home = await realpath(await mkdtemp(join(tmpdir(), "code-shell-panel-command-")));
  process.env.HOME = home;
  process.env.CODE_SHELL_HOME = join(home, ".code-shell");
  project = join(home, "project's 本地");
  source = join(home, "source");
  for (const dir of ["app/tools", ".codeshell-panel"])
    await mkdir(join(source, dir), { recursive: true });
  await mkdir(join(project, ".code-shell"), { recursive: true });
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId] }),
  );
  await decideTrust("trusted");
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousState === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousState;
  await rm(home, { recursive: true, force: true });
});

test("panel startup skips agent setup, provider clients and unrelated commands", () => {
  const handlers = ["panel", "run", "repl", "runs", "plugin"].map((key) =>
    join(dirname(entry), "commands", key + ".ts"),
  );
  handlers.push(join(dirname(entry), "../bootstrap/setup.ts"));
  const child = runCommand(
    "-e",
    String.raw`process.execArgv = [];
     process.argv = [process.execPath, "main.ts", "panel", "startup", "--json"];
     await import(${JSON.stringify(entry)});
     const loaded = ${JSON.stringify(handlers)}.filter(path => require.cache[path]);
     const heavy = Object.keys(require.cache).filter(path =>
       path.replaceAll("\\", "/").match(/\/(?:node_modules\/(?:openai|gpt-tokenizer)|core\/(?:src|dist)\/index(?:\.internal)?\.[jt]s$)/)
     ).slice(0, 5);
     console.log(JSON.stringify({ loaded, heavy }));`,
  );
  expect(child.status, child.stderr).toBe(0);
  const [status, handlersLoaded] = child.stdout.trim().split("\n");
  expect(JSON.parse(status!)).toEqual({ project, state: "off" });
  // The real Panel handler is the positive control for the runtime's module cache.
  expect(JSON.parse(handlersLoaded!)).toEqual({ loaded: [handlers[0]], heavy: [] });
});

test("panel list and console use the installed reviewed version and omit provider credentials", async () => {
  await install("1.0.0");
  await rm(source, { recursive: true });
  const list = runCommand(entry, "panel", "list", "--json");
  expect(list.status, list.stderr).toBe(0);
  expect(JSON.parse(list.stdout)).toEqual({
    project,
    panels: [{ id: appId, version: "1.0.0", console: true }],
  });
  const terminal = runCommand(entry, "panel", "console", appId, "--project", project);
  expect(terminal.status, terminal.stderr).toBe(0);
  expect(JSON.parse(terminal.stdout)).toEqual({
    version: "1.0.0",
    args: ["--project", project],
    cwd: project,
    leaked: false,
    input: "ops\n:quit\n",
  });
});

test.skipIf(process.platform === "win32")(
  "terminating the host also stops its foreground panel",
  async () => {
    // Send SIGTERM to the Host PID alone, as a terminal supervisor would.
    // A bounded watchdog ensures that even the failing case cleans up the fixture.
    await writeFile(
      join(source, "app/tools/console.mjs"),
      `
    const timer = setTimeout(() => { process.exitCode = 7; }, 4000);
    process.once("SIGTERM", () => {
      clearTimeout(timer);
      process.stdout.write("stopped");
      process.exitCode = 143;
    });
    process.stdout.write("ready");
  `,
    );
    await install("1.0.0", false);
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import { createPanelCommand } from ${JSON.stringify(panel)};
     await createPanelCommand().parseAsync(["console", "${appId}"], { from: "user" });`,
      ],
      { cwd: project, timeout: 15000, stdio: ["ignore", "pipe", "pipe"] },
    );
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output === "ready") child.kill("SIGTERM");
    });
    const [code] = await closed;
    expect(output).toBe("readystopped");
    expect(code).toBe(143);
  },
  25000,
);

test.skipIf(process.platform === "win32")(
  "an interactive panel handles terminal SIGINT only once",
  async () => {
    await writeFile(
      join(source, "app/tools/console.mjs"),
      `
    let interrupts=0;
    process.on("SIGINT",()=>{interrupts++;});
    process.emit("SIGINT","SIGINT");
    process.stdout.write("ready");
    setTimeout(()=>process.stdout.write(String(interrupts)),450);
  `,
    );
    await install("1.0.0", false);
    const child = picker(["console", appId]);
    let text = "";
    child.child.stdout.on("data", (chunk) => {
      text += chunk;
      if (text === "ready") child.child.kill("SIGINT");
    });
    await once(child.child, "close");
    expect(text).toBe("ready1");
  },
  25000,
);

test("console without an id offers an explicit terminal choice and never consumes a pipe", async () => {
  await install("1.0.0");
  const piped = run("console");
  expect(piped.status).not.toBe(0);
  expect(piped.stderr).toContain("code-shell panel console <app-id>");
  expect(piped.stdout).toBe("");
  for (const answer of ["1", appId]) {
    const choice = picker();
    expect(await choice.menu).toBeUndefined();
    choice.answer(answer + "\n");
    const result = await choice.result;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain(appId);
    expect(JSON.parse(result.stdout)).toMatchObject({ cwd: project, version: "1.0.0" });
  }
  const cancel = picker();
  expect(await cancel.menu).toBeUndefined();
  cancel.answer("999\n\n");
  expect(await cancel.result).toMatchObject({ code: 0, stdout: "" });
  expect(run("startup").stdout.trim()).toBe("off");
}, 60000);

test("picker filters by localized name or ID without changing numbers or selecting hidden rows", async () => {
  const other = "second-panel";
  await install("1.0.0");
  await install("2.0.0", true, other);
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId, other] }),
  );
  const choice = picker();
  expect(await choice.menu).toBeUndefined();
  choice.answer("/演示\n1\n2\n");
  const result = await choice.result;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("2. 演示面板");
  expect(result.stderr).toContain("Choose a listed number");
  expect(JSON.parse(result.stdout).version).toBe("2.0.0");
  const setting = picker(["startup", "--choose"]);
  expect(await setting.menu).toBeUndefined();
  setting.answer("/SECOND-\n" + appId + "\n/missing\n2\n/\n1\n");
  const saved = await setting.result;
  expect(saved.code, saved.stderr).toBe(0);
  expect(saved.stderr).toContain("No matching panels.");
  expect(saved.stderr.match(/Choose a listed number/g)).toHaveLength(2);
  expect(saved.stdout).toContain(project);
  expect(JSON.parse(run("startup", "--json").stdout).appId).toBe(appId);
  expect(run("startup", "--off").stdout).toContain(project);
}, 60000);

test("interactive panel lists and status name the project and saved choice, preserving pipes", async () => {
  await install("1.0.0", false);
  await install("2.0.0", true, "second-panel");
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId, "second-panel"] }),
  );
  const zh = { LANG: "zh_CN.UTF-8" };
  const terminal = async (...args: string[]) => {
    const result = await picker(args, zh).result;
    expect(result.code, result.stderr).toBe(0);
    return result.stdout;
  };
  const list = await terminal("list");
  expect(list).toContain(project);
  expect(list).toContain("Local example");
  expect(list).toContain("无 CLI");
  expect(list).toContain("演示面板");
  expect(list).toContain("code-shell panel console second-panel");
  expect(list).toContain("code-shell panel startup --choose");
  expect(await terminal("startup")).toContain("普通聊天");
  expect(run("startup", "--menu").status).toBe(0);
  expect(await terminal("list")).toContain("每次启动时选择");
  expect(run("startup", "second-panel").status).toBe(0);
  const ready = await terminal("startup");
  expect(ready).toContain(project);
  expect(ready).toContain("second-panel 2.0.0");
  expect(ready).toContain("已就绪");
  expect(await terminal("list")).toContain("[启动页]");
  const english = await picker(["list"]).result;
  expect(english.stdout).toContain("Another panel");
  expect(english.stdout).toContain("[startup]");
  expect(await terminal("list", "--json")).toBe(run("list", "--json").stdout);
  expect(run("list").stdout).not.toContain("Another panel");
  expect(await terminal("startup", "--json")).toBe(run("startup", "--json").stdout);
  await install("2.1.0", true, "second-panel");
  expect(await terminal("startup")).toContain("重新选择");
  expect(await terminal("list")).not.toContain("[启动页]");
}, 60000);

test("commands for another project keep its absolute directory through listing, selection and reset", async () => {
  await install("1.0.0");
  const other = join(home, "B's 演示 $HOME & team");
  await mkdir(join(other, ".code-shell"), { recursive: true });
  await writeFile(
    join(other, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId] }),
  );
  const target = ["--project", join("..", "B's 演示 $HOME & team")];
  const directory =
    "'" + other.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
  const suffix = " --project " + directory;
  const reset = "code-shell panel startup --off" + suffix;
  const launch = "code-shell panel console " + appId + suffix;
  const list = await picker(["list", ...target]).result;
  expect(list.code, list.stderr).toBe(0);
  expect(list.stdout).toContain(launch);
  expect(list.stdout).toContain("code-shell panel startup --choose" + suffix);
  expect(run("list", ...target).stdout).toContain(launch);
  const menu = picker(["startup", "--choose", ...target], { LANG: "zh_CN.UTF-8" });
  await menu.menu;
  menu.answer("*\n");
  const result = await menu.result;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(reset);
  expect(run("startup", ...target).stdout).toContain(reset);
  expect(run("startup", appId, ...target).stdout).toContain(reset);
  expect((await picker(["list", ...target]).result).stdout).toContain(reset);
  expect(JSON.parse(run("startup", ...target, "--json").stdout)).toMatchObject({
    project: other,
    state: "ready",
    appId,
  });
  expect(JSON.parse(run("startup", "--json").stdout)).toEqual({ project, state: "off" });
  if (process.platform !== "win32") {
    const parsed = spawnSync("/bin/sh", ["-c", "set -- " + launch + '\nprintf "%s\\n" "$@"'], {
      encoding: "utf8",
    });
    expect(parsed.stdout.split("\n")).toEqual([
      "code-shell",
      "panel",
      "console",
      appId,
      "--project",
      other,
      "",
    ]);
  }
}, 60000);

test("project paths unsafe to copy never produce a command for the current directory", async () => {
  if (process.platform === "win32") return;
  await install("1.0.0");
  const other = join(home, "second\nproject");
  await mkdir(join(other, ".code-shell"), { recursive: true });
  await writeFile(
    join(other, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId] }),
  );
  const target = ["--project", other];
  const list = await picker(["list", ...target]).result;
  expect(list.code, list.stderr).toBe(0);
  expect(list.stdout).not.toContain("code-shell panel console");
  expect(list.stdout).not.toContain("second\nproject");
  const result = run("startup", "--menu", ...target);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain("code-shell panel startup --off");
  expect(JSON.parse(run("startup", ...target, "--json").stdout)).toEqual({
    project: other,
    state: "menu",
  });
}, 60000);

test("localized terminal menus use project titles and always accept alternate names when filtering", async () => {
  await install("1.0.0");
  await install("2.0.0", true, "second-panel");
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId, "second-panel"] }),
  );
  const locale = { LANG: "en_US.UTF-8", LC_MESSAGES: "zh_CN.UTF-8" };
  const choice = picker(["console"], locale);
  expect(await choice.menu).toBeUndefined();
  choice.answer("/Another\n1\n2\n");
  const selected = await choice.result;
  expect(selected.code, selected.stderr).toBe(0);
  expect(selected.stderr).toContain("1. Local example");
  expect(selected.stderr).toContain("2. 演示面板");
  expect(selected.stderr).toContain("2. Another panel");
  expect(selected.stderr).toContain("请选择列表中的序号或面板 ID");
  expect(JSON.parse(selected.stdout).version).toBe("2.0.0");
  const prefs = picker(["startup", "--choose"], { LANG: "zh-CN" });
  expect(await prefs.menu).toBeUndefined();
  prefs.answer("/不存在\n/\n\n");
  const cancelled = await prefs.result;
  expect(cancelled.stderr).toContain("0. 普通聊天");
  expect(cancelled.stderr).toContain("没有匹配的面板");
  expect(cancelled.stdout).toBe("");
  const pinned = picker(["console"], { ...locale, LC_ALL: "C" });
  expect(await pinned.menu).toBeUndefined();
  pinned.answer("\n");
  expect((await pinned.result).stderr).toContain("2. Another panel");
  expect(run("startup").stdout.trim()).toBe("off");
}, 60000);

test("picker terms combine a visible ID, title and version without selecting hidden rows", async () => {
  await install("1.0.0");
  await install("2.0.0", true, "second-panel");
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId, "second-panel"] }),
  );
  const choice = picker(["console"], { LANG: "en_US.UTF-8" });
  expect(await choice.menu).toBeUndefined();
  choice.answer("/SECOND   演示 2.0.0\n1\n2\n\n");
  const selected = await choice.result;
  expect(selected.code, selected.stderr).toBe(0);
  expect(selected.stderr).toContain("2. 演示面板");
  expect(selected.stderr.match(/Choose a listed number/g)).toHaveLength(1);
  expect(JSON.parse(selected.stdout).version).toBe("2.0.0");
  const settings = picker(["startup", "--choose"], { LANG: "zh_CN.UTF-8" });
  expect(await settings.menu).toBeUndefined();
  settings.answer("/local second\n2\n/another 1.0.0\n2\n/another SECOND 2.0.0\n2\n\n");
  const result = await settings.result;
  expect(result.stderr).toContain("没有匹配的面板");
  expect(result.stderr).toContain("2. Another panel");
  expect(result.stderr.match(/请选择列表中的序号/g)).toHaveLength(2);
  expect(JSON.parse(run("startup", "--json").stdout).appId).toBe("second-panel");
}, 60000);

test("an ordinary picker labels the exact startup package without saving or launching it", async () => {
  await install("1.0.0");
  await install("2.0.0", true, "second-panel");
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId, "second-panel"] }),
  );
  expect(run("startup", "second-panel").status).toBe(0);
  const before = run("startup", "--json").stdout;
  const choice = picker(["console"], { LANG: "zh_CN.UTF-8" });
  await choice.menu;
  choice.answer("/local\n/演示\n\n");
  const result = await choice.result;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
  const marked = result.stderr.split(/\r?\n/).filter((line) => line.includes("[启动页]"));
  expect(marked).toHaveLength(2);
  for (const line of marked) expect(line).toContain("2. 演示面板  ·  second-panel  2.0.0");
  expect(run("startup", "--json").stdout).toBe(before);
  await writeFile(join(source, "app/a.css"), "/* same version, different bytes */");
  await install("2.0.0", true, "second-panel");
  const next = picker();
  await next.menu;
  next.answer("\n");
  const changed = await next.result;
  expect(changed.stderr).toContain("2. Another panel");
  expect(changed.stderr).not.toContain("[startup]");
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("needs-review");
}, 60000);

test("a foreground console can return to the project picker but cannot choose the next panel", async () => {
  const entryFile = join(source, "app/tools/console.mjs");
  async function fixture(request: string, code = 0) {
    await writeFile(
      entryFile,
      `import { writeSync } from "node:fs";
       if (process.env.CODESHELL_PANEL_PICKER === "fd3-v1") writeSync(3, ${JSON.stringify(request)});
       else console.log("no picker");
       process.exitCode = ${code};`,
    );
    await install("1.0.0", false);
  }
  const args = ["console", appId];
  await fixture("?");
  expect(run(...args).stdout.trim()).toBe("no picker");
  expect(run("startup", appId).status).toBe(0);
  const choice = picker(args);
  expect(await choice.menu).toBeUndefined();
  choice.answer("\n");
  expect(await choice.result).toMatchObject({ code: 0, stdout: "" });
  expect((await choice.result).stderr).toContain("local-example  1.0.0  [startup]");
  expect(run("startup").stdout).toContain(appId);
  for (const [request, code] of [
    ["?" + appId, 0],
    ["?", 8],
  ] as const) {
    await fixture(request, code);
    const ignored = await picker(args).result;
    expect(ignored).toMatchObject({ code, stdout: "" });
    expect(ignored.stderr).not.toContain("Number or panel ID");
  }
}, 60000);

test("startup --choose sets or clears the default without starting a process or consuming a pipe", async () => {
  await install("1.0.0");
  const args = ["startup", "--choose"];
  for (const extra of [[], ["--off"], [appId], ["--json"]]) {
    const piped = run(...args, ...extra);
    expect(piped.status).not.toBe(0);
    expect(piped.stdout).toBe("");
  }
  const choose = picker(args);
  expect(await choose.menu).toBeUndefined();
  choose.answer("1\n");
  const result = await choose.result;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("0. Normal chat");
  expect(result.stderr).toContain("0. Normal chat (turn off panel startup)  [saved]");
  expect(result.stdout).toContain("Interactive code-shell will open " + appId);
  expect(result.stdout).not.toContain("cwd");
  expect(JSON.parse(run("startup", "--json").stdout)).toMatchObject({ state: "ready", appId });
  const cancel = picker(args);
  expect(await cancel.menu).toBeUndefined();
  cancel.answer("999\n\n");
  const cancelled = await cancel.result;
  expect(cancelled).toMatchObject({ code: 0, stdout: "" });
  expect(cancelled.stderr).toContain("1. Local example  ·  " + appId + "  1.0.0  [saved]");
  expect(run("startup").stdout).toContain(appId);
  await writeFile(join(project, ".code-shell/settings.json"), "{}");
  const clear = picker(args);
  expect(await clear.menu).toBeUndefined();
  clear.answer("0\n");
  const cleared = await clear.result;
  expect(cleared.code).toBe(0);
  expect(cleared.stderr).toContain("Saved panel is no longer available");
  expect(cleared.stderr).not.toContain("*. Ask at every launch");
  expect(cleared.stderr).not.toContain("Number or panel ID");
  expect(cleared.stderr).not.toContain("[saved]");
  expect(run("startup").stdout.trim()).toBe("off");
}, 60000);

test("the optional startup menu asks each time and never approves an executable", async () => {
  await install("1.0.0");
  const choose = picker(["startup", "--choose"], { LANG: "zh_CN.UTF-8" });
  expect(await choose.menu).toBeUndefined();
  choose.answer("*\n");
  const configured = await choose.result;
  expect(configured.stderr).toContain("每次启动时选择");
  expect(configured.stdout).not.toContain("cwd");
  const status = () => JSON.parse(run("startup", "--json").stdout);
  expect(status()).toEqual({ project, state: "menu" });
  expect(attemptStartup({ input: "\n" })).toBe("normal-startup");
  expect(attemptStartup({ input: "0\n" })).toBe("normal-startup");
  expect(attemptStartup({ input: "" })).toBe("");
  expect(attemptStartup({ input: "1\n", interactive: false })).toBe("normal-startup");
  expect(attemptStartup({ input: "1\n", args: ["repl"] })).toBe("normal-startup");
  expect(JSON.parse(attemptStartup({ input: "1\n" }))).toMatchObject({
    cwd: project,
    version: "1.0.0",
  });
  expect(status()).toEqual({ project, state: "menu" });
  const menu = picker(["startup", "--choose"]);
  expect(await menu.menu).toBeUndefined();
  menu.answer("0\n");
  expect((await menu.result).stderr).toContain("Ask at every launch  [saved]");
  expect(status().state).toBe("off");
  expect(run("startup", "--menu").status).toBe(0);
  for (const extra of ["--json", "--off", "--choose", appId])
    expect(run("startup", "--menu", extra).status).not.toBe(0);
  await writeFile(join(project, ".code-shell/settings.json"), "{}");
  expect(attemptStartup({ input: "1\n" })).toBe("normal-startup");
  expect(status().state).toBe("menu");
  expect(run("startup", "--off").status).toBe(0);
}, 60000);

test("startup --choose refuses a competing edit or a changed package", async () => {
  await install("1.0.0");
  const args = ["startup", "--choose"];
  const stale = picker(args);
  expect(await stale.menu).toBeUndefined();
  expect(run("startup", appId).status).toBe(0);
  stale.answer("0\n");
  const result = await stale.result;
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("changed");
  expect(run("startup").stdout).toContain(appId);
  const changed = picker(args);
  expect(await changed.menu).toBeUndefined();
  await writeFile(join(source, "app/replacement.css"), "/* same version, different package */");
  await install("1.0.0");
  changed.answer(appId + "\n");
  expect((await changed.result).code).not.toBe(0);
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("needs-review");
  const recheck = picker(args, { LANG: "zh_CN.UTF-8" });
  expect(await recheck.menu).toBeUndefined();
  recheck.answer("\n");
  const displayed = await recheck.result;
  expect(displayed.stderr).toContain("目录或安装包已更换");
  expect(displayed.stderr).toContain(appId);
  expect(displayed.stderr).not.toContain("[已保存]");
  expect(displayed.stdout).toBe("");
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("needs-review");
}, 60000);

test("choosing a displayed panel cannot approve an unseen replacement", async () => {
  await install("1.0.0");
  const choice = picker();
  expect(await choice.menu).toBeUndefined();
  await writeFile(join(source, "app/replacement.css"), "/* same version, different package */");
  await install("1.0.0");
  choice.answer("1\n");
  const result = await choice.result;
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("changed");
}, 30000);

test("an unbound project, global disable or invalid id never opens a package", async () => {
  await install("1.0.0");
  const unbound = runCommand(entry, "panel", "console", appId, "--project", home);
  expect(unbound.status).toBe(1);
  expect(unbound.stdout).toBe("");
  expect(unbound.stderr).toContain("Extensions");
  expect(unbound.stderr).toContain("code-shell panel list");
  expect(unbound.stderr.trim().split("\n")).toHaveLength(1);
  expect(unbound.stderr).not.toContain(home);
  const invalid = run("console", "../outside\u001b[31m");
  expect(invalid.status).toBe(1);
  expect(invalid.stderr.trim()).toBe("Invalid panel ID. Run code-shell panel list.");
  for (const args of [["list", "--json"], ["startup"], ["console", appId]]) {
    const missing = run(...args, "--project", join(home, "missing"));
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr.trim()).toBe(
      "Project directory unavailable. Check --project and access permissions.",
    );
  }
  await writeFile(
    join(home, ".code-shell/settings.json"),
    JSON.stringify({ disabledPanelApps: [appId] }),
  );
  expect(JSON.parse(run("list", "--json").stdout).panels).toEqual([]);
  expect(run("console", appId).status).not.toBe(0);
}, 60000);

test("a project that is not trusted cannot enable a panel by its own settings", async () => {
  await install("1.0.0");
  const listed = () => JSON.parse(runCommand(entry, "panel", "list", "--json").stdout).panels;
  expect(listed()).toHaveLength(1);
  await decideTrust("untrusted");
  expect(listed()).toEqual([]);
  const refused = runCommand(entry, "panel", "console", appId);
  expect(refused.status).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("code-shell trust");
}, 60000);

test("a project pin chooses its own snapshot and damaged retained bytes cannot run", async () => {
  const old = await install("1.0.0");
  await install("2.0.0");
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({
      panelAppBindings: [appId],
      panelAppPins: {
        [appId]: {
          version: old.version,
          packageDigest: old.packageDigest,
          pinnedAt: new Date(Date.now() + 1000).toISOString(),
        },
      },
    }),
  );
  const pinned = run("console", appId);
  expect(pinned.status, pinned.stderr).toBe(0);
  expect(JSON.parse(pinned.stdout).version).toBe(old.version);
  await writeFile(
    join(panelAppPackageDir(appId, old.packageDigest!), "app/tools/console.mjs"),
    "console.log('unexpected')",
  );
  const refused = run("console", appId);
  expect(refused.status).not.toBe(0);
  expect(refused.stdout).toBe("");
  expect(JSON.parse(run("list", "--json").stdout)).toEqual({
    project,
    panels: [],
    issues: [{ id: appId, code: "package_unavailable" }],
  });
  expect(run("list").stdout).toContain(appId + "\tpackage unavailable");
});

test("an older installed app remains visible without advertising a console", async () => {
  await install("1.0.0", false);
  expect(JSON.parse(run("list", "--json").stdout).panels[0].console).toBe(false);
  expect(run("console", appId).status).not.toBe(0);
});

test("a GUI-only project offers no empty startup menu or unavailable desktop switch", async () => {
  await install("1.0.0", false);
  for (const LANG of ["en_US.UTF-8", "zh_CN.UTF-8"]) {
    const menu = picker(["startup", "--choose"], { LANG });
    const ended = await menu.menu;
    if (!ended) menu.answer("\n");
    const choice = await menu.result;
    expect(choice.code, choice.stderr).toBe(0);
    expect(choice.stderr).not.toMatch(
      /Ask at every launch|每次启动时选择|Number or panel ID|序号或面板 ID/,
    );
    expect(ended).toBeDefined();
    expect(choice.stderr).toContain("code-shell panel list");
    const desktop = await picker(["startup", "--desktop"], { LANG }).result;
    expect(desktop.code, desktop.stderr).toBe(0);
    expect(desktop.stdout).not.toMatch(/Run CLI|运行 CLI/);
    expect(desktop.stdout).toContain(
      LANG.startsWith("zh") ? "启动设置 → 打开" : "Startup settings → Open",
    );
  }
  expect(JSON.parse(run("startup", "--desktop", "--json").stdout)).toEqual({ project, panels: [] });
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("off");
}, 60000);

test("after removing the last console, the old menu can only be cancelled or cleared", async () => {
  await install("1.0.0");
  expect(run("startup", "--menu").status).toBe(0);
  await writeFile(join(project, ".code-shell/settings.json"), "{}");
  const clear = picker(["startup", "--choose"], { LANG: "zh_CN.UTF-8" });
  expect(await clear.menu).toBeUndefined();
  clear.answer("*\n0\n");
  const result = await clear.result;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).not.toContain("*. 每次启动时选择");
  expect(result.stderr).toContain("输入 0 恢复聊天");
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("off");
  expect(run("startup", "--desktop").stdout).not.toContain("Startup settings");
}, 60000);

test("a worktree inherits the binding but stays in the requested working directory", async () => {
  await install("1.0.0");
  const gitDirectory = join(project, ".git/worktrees/review");
  const review = join(home, "review");
  await mkdir(gitDirectory, { recursive: true });
  await mkdir(review);
  await writeFile(join(review, ".git"), "gitdir: " + gitDirectory + "\n");
  const result = run("console", appId, "--project", review);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ cwd: review, args: ["--project", review] });
});

test("startup --desktop is read-only and independent of the foreground startup panel", async () => {
  await install("1.0.0");
  expect(run("startup", appId).status).toBe(0);
  const status = () => run("startup", "--project", project, "--desktop", "--json");
  const first = status();
  expect(first.status, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toEqual({
    project,
    panels: [{ id: appId, version: "1.0.0", state: "off" }],
  });
  for (const extra of [appId, "--off", "--menu", "--choose"]) {
    const rejected = run("startup", "--desktop", extra);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("--desktop");
  }
  expect(run("startup", "--desktop", "--json", "--off").status).not.toBe(0);
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("ready");
  expect(await readdir(join(home, ".code-shell"))).not.toContain("panel-desktop-terminals");
  const zh = await picker(["startup", "--desktop"], { LANG: "zh_CN.UTF-8" }).result;
  expect(zh.code).toBe(0);
  expect(zh.stdout).toContain("桌面");
  expect(zh.stdout).toContain("启动设置");
  expect(zh.stdout).toContain("已关闭");
});

test("desktop startup reports each reviewed package independently and never launches it", async () => {
  const { desktopConsoleSelection, writePanelStartup } =
    await import("@cjhyy/code-shell-core/internal/panel-console");
  const { preparePanelConsole } = await import("@cjhyy/code-shell-server/panels/console");
  const other = "second-panel";
  await install("1.0.0");
  await install("2.0.0", true, other);
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [appId, other] }),
  );
  const first = (await preparePanelConsole(appId, project)).selection;
  const second = (await preparePanelConsole(other, project)).selection;
  writePanelStartup(project, desktopConsoleSelection(first), null, appId);
  const folder = join(home, ".code-shell/panel-desktop-terminals");
  const [file] = await readdir(folder);
  // Copying an ordinary CLI choice cannot approve Desktop startup.
  writePanelStartup(project, second, null, other);
  const status = () => {
    const result = run("startup", "--desktop", "--json");
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).panels;
  };
  const one = { id: appId, version: "1.0.0", state: "enabled" };
  const two = { id: other, version: "2.0.0", state: "enabled" };
  expect(status()).toEqual([one, { ...two, state: "needs-review" }]);
  writePanelStartup(project, desktopConsoleSelection(second), second, other);
  expect(status()).toEqual([one, two]);
  expect(run("startup").stdout.trim()).toBe("off");
  expect(run("startup", "--desktop").stdout).toContain("2 enabled");
  await writeFile(join(source, "app/changed.css"), "/* same version, different bytes */");
  await install("1.0.0");
  expect(status()).toEqual([{ ...one, state: "needs-review" }, two]);
  await writeFile(join(folder, file!), "broken");
  expect(status()).toEqual([{ ...one, state: "invalid" }, two]);
  await writeFile(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({ panelAppBindings: [other] }),
  );
  expect(status()).toEqual([two]);
}, 60000);

test("startup is an explicit local selection for bare interactive launches only", async () => {
  await install("1.0.0");
  expect(run("startup").stdout.trim()).toBe("off");
  const chosen = run("startup", appId);
  expect(chosen.status, chosen.stderr).toBe(0);
  expect(chosen.stdout).not.toContain('"input"');
  expect(run("startup").stdout).toContain("local-example 1.0.0 (ready)");
  expect(JSON.parse(run("startup", "--json").stdout)).toEqual({
    project,
    state: "ready",
    appId,
    version: "1.0.0",
  });
  expect(run("startup", "--json", "--off").status).not.toBe(0);
  expect(JSON.parse(attemptStartup())).toMatchObject({
    version: "1.0.0",
    cwd: project,
    input: "ops\n",
  });
  expect(attemptStartup({ interactive: false })).toBe("normal-startup");
  for (const args of [["repl"], ["--resume", "id"], ["run", "a task"]])
    expect(attemptStartup({ args })).toBe("normal-startup");
  expect(run("startup", "--off").status).toBe(0);
  expect(attemptStartup()).toBe("normal-startup");
}, 60000);

test("an update, replaced workspace, revoked binding or corrupt startup file cannot start a panel", async () => {
  await install("1.0.0");
  expect(run("startup", appId).status).toBe(0);
  await install("2.0.0");
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("needs-review");
  expect(run("list").stdout).toContain("directory or package changed");
  expect(attemptStartup()).toBe("normal-startup");
  expect(run("startup", appId).status).toBe(0);
  await rename(project, project + ".old");
  await mkdir(join(project, ".code-shell"), { recursive: true });
  const settings = join(project, ".code-shell/settings.json");
  await writeFile(settings, JSON.stringify({ panelAppBindings: [appId] }));
  expect(attemptStartup()).toBe("normal-startup");
  expect(run("startup", appId).status).toBe(0);
  await writeFile(settings, JSON.stringify({ panelAppBindings: [] }));
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("unavailable");
  expect(attemptStartup()).toBe("normal-startup");
  await writeFile(settings, JSON.stringify({ panelAppBindings: [appId] }));
  const preferences = join(home, ".code-shell/panel-console-startup");
  const [file] = await readdir(preferences);
  await writeFile(join(preferences, file!), '{"command":"do not run"}');
  expect(JSON.parse(run("startup", "--json").stdout)).toEqual({ project, state: "invalid" });
  expect(attemptStartup()).toBe("normal-startup");
  const manual = picker();
  await manual.menu;
  manual.answer("1\n");
  const result = await manual.result;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).not.toContain("[startup]");
  expect(JSON.parse(result.stdout).version).toBe("2.0.0");
  expect(JSON.parse(run("startup", "--json").stdout).state).toBe("invalid");
  expect(run("startup", "--off").status).toBe(0);
  expect(run("startup").stdout.trim()).toBe("off");
}, 60000);
