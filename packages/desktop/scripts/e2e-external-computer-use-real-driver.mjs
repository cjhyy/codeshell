/*
 * Real-driver acceptance for Computer Use in external-runtime sessions (a Claude
 * Code session, then a Codex session): the isolated app drives a REAL
 * "CodeShell Computer Use.app" and its cua-driver against one Calculator
 * instance this script starts and quits, and writes with `set_value` into a new
 * untitled document of a TextEdit instance it starts (skipped when TextEdit is
 * already running), then discards that document through its own window.
 *
 * THIS ACTS ON THE DESKTOP IT RUNS ON. It is not part of any test chain and
 * refuses to start unless both are set:
 *
 *   CODESHELL_E2E_REAL_COMPUTER_USE=act-on-my-desktop
 *   CODESHELL_E2E_REAL_COMPUTER_USE_BUNDLE=/abs/path/CodeShell Computer Use.app
 *
 * Pass --calculator-only to exercise Calculator without opening TextEdit or
 * inspecting its saved-state directories. --verify-typing-yield waits for an operator
 * to type x repeatedly in the owned TextEdit document for six seconds.
 * --exercise-input-yield replays the keyboard activity clock for PID-scoped native test keystrokes.
 *
 * The bundle must be one macOS already trusts for Accessibility (for example
 * the helper inside an installed CodeShell). A freshly built helper is ad-hoc
 * signed and is refused here: starting it could make macOS ask for permission.
 *
 * What keeps it harmless:
 * - Before anything starts: the bundle's signature is checked, the driver
 *   version must be the pinned one, and the helper's own passive status read
 *   (AXIsProcessTrusted, never the prompting variant) must say "granted".
 * - Inputs address test-owned processes. Browser upload uses window-scoped
 *   input in its native picker. --browser-fixtures briefly fronts the
 *   identified fixture sheet to switch it into list view.
 *   No pixel click, global hotkey, launch through the driver, or screenshot
 *   (`include_screenshot:false`: a capture can raise macOS's own periodic
 *   screen-recording confirmation).
 * - A click's or set_value's target is resolved from the tree read in the same
 *   turn and is sent only when exactly one element matches.
 * - The operator run uses the real idle clock. The opt-in replay also counts
 *   each native test keystroke delivered to the owned document as activity.
 * - The ⌘⇧Esc stop shortcut stays virtual, so an installed CodeShell keeps it.
 */
import { performance } from "node:perf_hooks";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  ACCEPTANCE_MOCK_KEYCHAIN_ENV,
  assert,
  captureRendererErrors,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import {
  approveOnce,
  claudeTurn,
  computerUseLog,
  dismissTrust,
  muteStopNotice,
  pause,
  registerProject,
  selectModel,
  send,
  waitFor,
} from "./external-computer-use-acceptance-kit.mjs";

const operatorTyping = process.argv.includes("--verify-typing-yield");
const exerciseInput = process.argv.includes("--exercise-input-yield");
const execFile = promisify(execFileCallback);
const OPT_IN = "act-on-my-desktop";
const bundle = process.env.CODESHELL_E2E_REAL_COMPUTER_USE_BUNDLE;
if (process.env.CODESHELL_E2E_REAL_COMPUTER_USE !== OPT_IN || !bundle?.startsWith("/")) {
  console.error(
    `Refusing to run: this spec acts on the real desktop. Set CODESHELL_E2E_REAL_COMPUTER_USE=${OPT_IN} ` +
      "and CODESHELL_E2E_REAL_COMPUTER_USE_BUNDLE to an already-authorised CodeShell Computer Use.app.",
  );
  process.exit(2);
}
assert(process.platform === "darwin", "The real-driver acceptance needs macOS");
process.env[ACCEPTANCE_MOCK_KEYCHAIN_ENV] = "1";

const TARGET = { name: "Calculator", path: "/System/Applications/Calculator.app" };
const SERVER = "codeshell_computer";
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helperPath = join(bundle, "Contents", "MacOS", "codeshell-computer-use");
const driverPath = join(bundle, "Contents", "Resources", "cua-driver");
const evidenceDir = process.env.CODESHELL_ACCEPTANCE_SCREENSHOT_DIR;
const isolated = await makeIsolatedElectronHome("codeshell-computer-use-real-");
const projectPath = join(isolated.home, "acceptance-project");
// A new untitled document only: no open panel, and no window restored from or
// saved into the user's TextEdit state.
const EDITOR = { name: "TextEdit", path: "/System/Applications/TextEdit.app" };
const EDITOR_ARGS = [
  "-NSShowAppCentricOpenPanelInsteadOfUntitledFile",
  "NO",
  "-ApplePersistenceIgnoreState",
  "YES",
];
const CODEX_MODEL = "codex/gpt-5.6-sol";
let app, win, cli, targetPid, editorPid, editorSkipped, editorStateBefore;

const run = async (command, args, options = {}) => {
  const { stdout, stderr } = await execFile(command, args, { encoding: "utf8", ...options });
  return stdout + stderr;
};
const pids = async (...pgrepArgs) =>
  (await run("/usr/bin/pgrep", pgrepArgs).catch(() => "")).split("\n").filter(Boolean).map(Number);

async function evidence(name, value) {
  if (!evidenceDir) return;
  await mkdir(evidenceDir, { recursive: true });
  if (name.endsWith(".png"))
    await win.screenshot({ path: join(evidenceDir, name), animations: "disabled" });
  else await writeFile(join(evidenceDir, name), JSON.stringify(value, null, 2));
}

/** Everything here is passive: no helper daemon, no permission request. */
async function preflight() {
  const requirement = await run("/usr/bin/codesign", ["-d", "-r-", bundle]);
  await run("/usr/bin/codesign", ["--verify", "--strict", bundle]);
  assert(
    requirement.includes("designated =>") && !requirement.includes("cdhash"),
    `The helper is ad-hoc signed; macOS cannot already trust it:\n${requirement}`,
  );
  const lock = JSON.parse(
    await readFile(join(appDir, "resources", "cua-driver.lock.json"), "utf8"),
  );
  const version = (await run(driverPath, ["--version"])).trim();
  assert(
    version === `cua-driver ${lock.version}`,
    `The bundle carries ${version}; this build is pinned to cua-driver ${lock.version}`,
  );
  // The helper's `status` reads AXIsProcessTrusted / CGPreflightScreenCaptureAccess.
  const status = JSON.parse(
    await run(helperPath, ["launch", "status"], {
      env: { HOME: isolated.home, TMPDIR: process.env.TMPDIR, PATH: "/usr/bin:/bin" },
      timeout: 15_000,
    }),
  );
  assert(
    status.version === 1 && status.requested === false && status.accessibility === true,
    `Accessibility is not granted to this helper (${JSON.stringify(status)}); not starting it`,
  );
  assert(
    (await pids("-x", TARGET.name)).length === 0,
    `${TARGET.name} is already running; this spec only acts on an instance it started`,
  );
  // TextEdit may hold the user's documents: if it runs, set_value is skipped.
  if (process.argv.includes("--calculator-only")) editorSkipped = "--calculator-only";
  else if ((await pids("-x", EDITOR.name)).length)
    editorSkipped = `${EDITOR.name} is already running for the user`;
  else editorStateBefore = await editorState();
  console.log(
    `acceptance: preflight ok — ${version}, ${requirement.split("\n").find((line) => line.includes("designated =>"))}`,
  );
  console.log(`acceptance: helper status (passive) ${JSON.stringify(status)}`);
}

/** Names in TextEdit's autosave and saved-state folders (read only). */
async function editorState() {
  const library = join(homedir(), "Library", "Containers", "com.apple.TextEdit", "Data", "Library");
  const names = [];
  for (const folder of ["Autosave Information", "Saved Application State"])
    names.push(
      ...(await readdir(join(library, folder)).catch(() => [])).map((n) => `${folder}/${n}`),
    );
  return JSON.stringify(names.sort());
}

/** Start an instance of our own, in the background (-g: never fronted; -n: new). */
async function startApp(target, args = []) {
  await run("/usr/bin/open", [
    "-g",
    "-n",
    "-a",
    target.path,
    ...(args.length ? ["--args", ...args] : []),
  ]);
  const [pid, ...others] = await waitFor(
    async () => ((await pids("-x", target.name)).length ? pids("-x", target.name) : undefined),
    `${target.name} to start`,
  );
  assert(others.length === 0, `More than one ${target.name} appeared; not acting on any`);
  return pid;
}

async function stopApp(target, pid) {
  if (!pid) return;
  const command = (await run("/bin/ps", ["-p", String(pid), "-o", "comm="]).catch(() => "")).trim();
  if (command.endsWith(`/${target.name}`)) process.kill(pid, "SIGTERM");
}

async function confirmGone(target, pid) {
  for (let i = 0; i < 50 && pid && (await pids("-x", target.name)).includes(pid); i++)
    await pause(100);
  if (pid && (await pids("-x", target.name)).includes(pid)) {
    console.error(`${target.name} (pid ${pid}) is still running`);
    process.exitCode = 1;
  }
}

const structured = (entry) => entry?.result?.structuredContent ?? {};
const refusal = (entry) => structured(entry).reason;
const buttons = (entry) =>
  (structured(entry).elements ?? []).filter((element) => element.role === "AXButton");
/** Non-interactive display text lives in observations on driver 0.66. */
const display = (entry) =>
  (structured(entry).observations ?? [])
    .filter((item) => item.role === "AXStaticText" && typeof item.value === "string")
    .map((item) => item.value.replace(/\u200e/g, ""))
    .join(" | ");

async function permissionMode(option) {
  await win
    .getByRole("button", { name: /默认权限|完全访问权限|Default|Full access/ })
    .first()
    .click();
  await win.getByRole("option", { name: option }).click();
}

const codexTurn = async (count) =>
  waitFor(
    async () => {
      const turns = (await cli.codexEvents()).filter((entry) => entry.event === "scripted-turn");
      return turns.length >= count ? turns[count - 1] : undefined;
    },
    `scripted Codex turn ${count}`,
    40_000,
  );

/**
 * Answer one Codex approval card per call, in order. Each card must name its
 * tool (the elicitation itself carries none); each answer is followed by that
 * call finishing before the next card is looked at.
 */
async function answerCards(tools, answers) {
  const start = (await cli.computerCalls()).length;
  for (const [index, tool] of tools.entries()) {
    const answer = Array.isArray(answers) ? answers[index] : answers;
    await approveOnce(win).first().waitFor({ timeout: 30_000 });
    assert(
      await win.getByText(`Computer use: ${tool}`).last().isVisible(),
      `The approval card does not name ${tool}`,
    );
    const button =
      answer === "deny"
        ? win.getByRole("button", { name: /^(拒绝|Deny)$/ }).first()
        : approveOnce(win).first();
    await button.click();
    await waitFor(
      async () => (await cli.computerCalls()).length > start + index,
      `the ${tool} call to finish after "${answer}"`,
      40_000,
    );
  }
}

/**
 * A new untitled TextEdit document of our own: set its text through the real
 * driver's `set_value` (approved), read it back from the accessibility tree,
 * then discard the document by ending that TextEdit pid.
 */
async function setValueInOwnEditor() {
  if ((await pids("-x", EDITOR.name)).length)
    return console.log(`acceptance: set_value skipped — ${EDITOR.name} started meanwhile`);
  editorPid = await startApp(EDITOR, EDITOR_ARGS);
  console.log(`acceptance: started ${EDITOR.name} in the background (pid ${editorPid})`);
  await permissionMode(/默认权限|Default/);
  const list = { name: "list_windows", arguments: { pid: editorPid } };
  await cli.scriptCodex([{ computer: [{ ...list, delayMs: 2000 }], text: "real codex: editor" }]);
  await send(win, "codex, which windows does the editor have?");
  await answerCards(["list_windows"], "approve");
  const listed = await codexTurn(6);
  const windows = (structured(listed.computer[0]).windows ?? []).filter(
    (entry) => entry.pid === editorPid,
  );
  assert(
    windows.length === 1,
    `Expected one untitled ${EDITOR.name} window: ${JSON.stringify(windows).slice(0, 1500)}`,
  );
  const editorWindow = windows[0].window_id;
  console.log(`acceptance: ${EDITOR.name} window ${editorWindow} "${windows[0].title ?? ""}"`);

  const readEditor = {
    name: "get_window_state",
    arguments: {
      pid: editorPid,
      window_id: editorWindow,
      include_screenshot: false,
      tree_format: "elements",
    },
  };
  const VALUE = "CodeShell set_value 验收 ✓";
  const has = (entry) => JSON.stringify(structured(entry)).includes(VALUE);
  await cli.scriptCodex([
    {
      computer: [
        readEditor,
        {
          name: "set_value",
          arguments: { pid: editorPid, value: VALUE },
          tokenFrom: { call: 0, role: "AXTextArea" },
        },
        readEditor,
      ],
      text: "real codex: value set",
    },
  ]);
  await send(win, "codex, write the line into the document");
  const written = await codexTurn(7);
  await evidence("real-07-set-value.json", written);
  const [beforeValue, setValue, afterValue] = written.computer;
  assert(
    setValue.unresolved === undefined &&
      setValue.answer === "accept" &&
      setValue.result &&
      !setValue.result.isError &&
      !has(beforeValue) &&
      has(afterValue),
    `set_value did not land: ${JSON.stringify({
      setValue,
      text: (structured(beforeValue).elements ?? []).filter((e) => e.role === "AXTextArea"),
    }).slice(0, 2500)}`,
  );
  await win.getByText("real codex: value set").first().waitFor({ timeout: 15_000 });
  console.log(
    `acceptance: approved set_value landed and read back: ${JSON.stringify(setValue.result.structuredContent ?? setValue.result.content?.[0]?.text ?? "").slice(0, 300)}`,
  );

  if (operatorTyping || exerciseInput) {
    await permissionMode(/完全访问权限|Full access/);
    const probe = join(isolated.home, "typing-probe");
    await run("/usr/bin/swiftc", [
      join(appDir, "scripts/mimi-window-server-probe.swift"),
      "-o",
      probe,
    ]);
    const marker = "CodeShell resumed after typing";
    const typingSignal = join(isolated.home, "operator-is-typing");
    if (exerciseInput) {
      await app.evaluate(({ powerMonitor }, activity) => {
        const fs = process.getBuiltinModule("node:fs");
        const realIdle = powerMonitor.getSystemIdleTime.bind(powerMonitor);
        powerMonitor.getSystemIdleTime = () => {
          const sample = fs.statSync(activity, { throwIfNoEntry: false });
          return sample
            ? Math.min(realIdle(), Math.floor((Date.now() - sample.mtimeMs) / 1000))
            : realIdle();
        };
      }, typingSignal + ".activity");
    }
    await cli.scriptCodex([
      {
        computer: [
          readEditor,
          {
            name: "set_value",
            arguments: { pid: editorPid, window_id: editorWindow, value: marker },
            tokenFrom: { call: 0, role: "AXTextArea" },
          },
          readEditor,
        ],
        text: "real codex: verified typing yield",
      },
    ]);
    // Prepare the composer before the target becomes active. Dispatch Enter
    // inside this renderer only after input starts, keeping TextEdit in front.
    const composer = win.locator("textarea:visible").last();
    await composer.fill("codex, update the test document when its user pauses");
    if (operatorTyping) {
      await evidence("operator-typing-ready.json", {
        pid: editorPid,
        windowId: editorWindow,
        documentText: VALUE,
      });
      console.log(
        "acceptance: type x repeatedly for six seconds in the owned TextEdit document: " + VALUE,
      );
    }
    const probeOperation = operatorTyping ? "observe-editor-typing" : "exercise-editor-input";
    let probeFinished = false;
    const [times] = await Promise.all([
      run(probe, [probeOperation, String(editorPid), String(editorWindow), typingSignal])
        .then(async (stdout) => {
          const times = JSON.parse(
            stdout
              .trim()
              .split("\n")
              .find((line) => line.startsWith("{")),
          );
          await evidence("textedit-input-timing.json", { source: probeOperation, ...times });
          return times;
        })
        .finally(() => {
          probeFinished = true;
        }),
      (async () => {
        await waitFor(
          () =>
            readFile(typingSignal).then(
              () => true,
              () => {
                assert(!probeFinished, "Input probe ended before the first burst");
                return false;
              },
            ),
          "input in the fixture window",
          30 * 60_000,
        );
        await composer.dispatchEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        });
      })(),
    ]);
    const turn = await codexTurn(8);
    const notices = await app.evaluate(() => globalThis.fixturePresentation);
    const matches = notices.filter((e) => e.pid === editorPid && e.windowId === editorWindow);
    const held = matches.find(
      (e) => e.kind === "held" && e.at >= times.firstKey && e.at <= times.lastKey,
    );
    const released = matches.find((e) => e.kind === "released" && e.at > times.lastKey);
    const readText = (entry) =>
      structured(entry).elements?.find((e) => e.role === "AXTextArea")?.value;
    const typed = readText(turn.computer[0])?.includes("xx") === true;
    const landed = readText(turn.computer[2]) === marker;
    await evidence("real-typing-yield.json", {
      source: probeOperation,
      ...times,
      notices: matches,
      typed,
      landed,
    });
    assert(
      typed && held && released && landed,
      "TextEdit did not show native typing, hold, release, and the subsequent write",
    );
  }

  // This driver exposes the window's title-bar buttons without a title or
  // subrole, so no element can be told to be "close" for certain. The document
  // is discarded by ending our own TextEdit pid instead, and TextEdit's
  // autosave / saved-state folders are checked to have gained nothing.
  await stopApp(EDITOR, editorPid);
  await confirmGone(EDITOR, editorPid);
  const leftovers = await editorState();
  assert(
    leftovers === editorStateBefore,
    `TextEdit kept something of the discarded document: ${editorStateBefore} -> ${leftovers}`,
  );
  console.log(
    `acceptance: our ${EDITOR.name} (pid ${editorPid}) ended; no autosave or saved state left`,
  );
}

try {
  await preflight();
  cli = await installExternalCliFixture(join(isolated.home, "external-cli"));
  await mkdir(projectPath, { recursive: true });
  await mkdir(isolated.codeShellHome, { recursive: true });
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({ autoUpdates: false, featureFlags: { computer_use_cua: true } }),
  );
  // The driver's config lives under the isolated HOME; keep its telemetry off.
  await mkdir(join(isolated.home, ".cua-driver"), { recursive: true });
  await writeFile(
    join(isolated.home, ".cua-driver", "config.json"),
    JSON.stringify({ telemetry_enabled: false }),
  );
  await seedOfflinePluginBootstrap(isolated.codeShellHome);

  app = await launchCodeShellElectron({
    appDir,
    runtimeTimeoutMs: operatorTyping ? 35 * 60_000 : undefined,
    home: isolated.home,
    userDataDir: isolated.userDataDir,
    env: {
      PATH: cli.bin + ":" + process.env.PATH,
      CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
      CODESHELL_E2E_COMPUTER_USE_BUNDLE: bundle,
      CODESHELL_E2E_STOP_SHORTCUT: "virtual",
    },
  });
  // This opted-in harness launches both fixture apps itself. Match their signed
  // identities and system locations exactly before answering the native dialog.
  await app.evaluate(({ dialog }, browserFixtures) => {
    const original = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = (owner, options) => {
      if (options?.title !== "电脑操控授权") return original(owner, options);
      const allowed = [
        ["com.apple.calculator", "/System/Applications/Calculator.app"],
        ["com.apple.TextEdit", "/System/Applications/TextEdit.app"],
        ...(browserFixtures
          ? [
              ["com.google.Chrome", "/Applications/Google Chrome.app"],
              ["com.apple.Safari", "/Applications/Safari.app"],
              [
                "com.apple.Safari",
                "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app",
              ],
            ]
          : []),
      ].some(
        ([id, path]) =>
          options.message === "允许这个会话操控 " + id + "？" &&
          options.detail.split("\n")[0] === path,
      );
      (globalThis.fixtureGrantChoices ??= []).push({
        allowed,
        denied: !!globalThis.denyFixtureGrant,
      });
      return Promise.resolve({
        response: allowed && !globalThis.denyFixtureGrant ? 2 : 0,
        checkboxChecked: false,
      });
    };
  }, process.argv.includes("--browser-fixtures"));
  // Observe the presentation messages of this isolated Electron process. Keep only
  // coordinates, source and visibility; the transport credential never leaves Main.
  await app.evaluate(() => {
    const channel = process
      .getBuiltinModule("node:diagnostics_channel")
      .channel("net.server.socket");
    globalThis.fixturePresentation = [];
    channel.subscribe(({ socket }) => {
      const address = socket.server?.address();
      if (typeof address !== "string" || !/\/cs-actor-[^/]+\/activity\.sock$/.test(address)) return;
      let partial = "";
      socket.on("data", (chunk) => {
        partial += chunk;
        const lines = partial.split("\n");
        partial = lines.pop();
        for (const line of lines) {
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (event.type === "notice" && event.notice?.kind === "window") {
            const { pid, windowId, visibility } = event.notice;
            globalThis.fixturePresentation.push({ pid, windowId, visibility });
          } else if (event.type === "notice" && ["held", "released"].includes(event.notice?.kind)) {
            const { kind, pid, windowId } = event.notice;
            globalThis.fixturePresentation.push({ kind, pid, windowId, at: Date.now() });
          } else if (
            event.phase &&
            event.target &&
            Number.isFinite(event.target.x) &&
            Number.isFinite(event.target.y)
          ) {
            globalThis.fixturePresentation.push({
              action: event.action,
              source: event.targetSource,
              x: event.target.x,
              y: event.target.y,
            });
          }
        }
      });
    });
  });
  win = await findCodeShellWindow(app);
  await win.setViewportSize({ width: 1360, height: 860 });
  const errors = captureRendererErrors(win);
  await muteStopNotice(app);
  await dismissTrust(win);
  const appPid = await app.evaluate(() => process.pid);
  await waitFor(
    async () =>
      (await computerUseLog(isolated.codeShellHome)).some(
        (entry) => entry.msg === "cua_driver_running",
      ),
    "the real driver daemon to accept connections",
  );
  const chain = await run("/usr/bin/pgrep", ["-fl", `cs-cua-${appPid}-`]);
  assert(
    chain.includes(`${helperPath} launch serve`) &&
      chain
        .split("\n")
        .some(
          (line) =>
            line.includes(`${driverPath} serve`) && line.split(/\s+/).includes("--no-overlay"),
        ),
    `The app did not start the given helper and driver:\n${chain}`,
  );
  console.log(
    "acceptance: the app started the real helper and its driver daemon with --no-overlay",
  );

  await registerProject(app, win, projectPath);
  await dismissTrust(win);
  let companion;
  if (process.argv.includes("--browser-fixtures")) {
    await win.evaluate(() =>
      globalThis.codeshell.pet.setPresence({ visible: true, mode: "moving" }),
    );
    companion = await waitFor(
      () => app.windows().find((page) => page.url().endsWith("/mimi-companion.html")),
      "the isolated companion renderer",
    );
    await companion.evaluate(() => {
      const document = globalThis.document;
      const sample = () => {
        const card = document.querySelector(".mimi-work__card");
        if (card?.checkVisibility()) globalThis.fixtureSawBackgroundCard = true;
      };
      new globalThis.MutationObserver(sample).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
      });
      sample();
    });
  }
  await selectModel(win, "claude-code/sonnet");
  targetPid = await startApp(TARGET);
  console.log(`acceptance: started ${TARGET.name} in the background (pid ${targetPid})`);

  // --- Default permission mode: the first real call asks, and runs once approved.
  await cli.script([
    { computer: [{ name: "list_windows", arguments: { pid: targetPid } }], text: "real: listed" },
  ]);
  await send(win, "which windows does the calculator have?");
  await win
    .getByText(/Claude Code (想操控你的电脑|wants to control your computer)/)
    .waitFor({ timeout: 20_000 });
  await evidence("real-01-approval-card.png");
  await approveOnce(win).first().click();
  const listed = await claudeTurn(win, cli, 1);
  await evidence("real-01-list-windows.json", listed.computer);
  assert(
    listed.mcpServers.includes(SERVER) && listed.computer[0].asked && listed.computer[0].allowed,
    "The real driver call was not offered, asked about and approved",
  );
  const windows = (structured(listed.computer[0]).windows ?? []).filter(
    (entry) => entry.pid === targetPid,
  );
  assert(
    windows.length >= 1,
    `No window of our ${TARGET.name}: ${JSON.stringify(listed.computer[0].result).slice(0, 1500)}`,
  );
  const windowId = windows[0].window_id;
  await win.getByText("real: listed").first().waitFor({ timeout: 15_000 });
  console.log(`acceptance: approved list_windows reached the real driver (window ${windowId})`);

  // --- Full access: read the tree, press one button by element, read it back.
  await win.getByRole("button", { name: /默认权限|Default/ }).click();
  await win.getByRole("option", { name: /完全访问权限|Full access/ }).click();
  const read = {
    name: "get_window_state",
    arguments: {
      pid: targetPid,
      window_id: windowId,
      include_screenshot: false,
      tree_format: "elements",
    },
  };
  const press = (label, call = 0) => ({
    name: "click",
    arguments: { pid: targetPid },
    tokenFrom: { call, role: "AXButton", label },
  });
  await cli.script([
    {
      computer: [read, press("1"), read],
      text: "real: pressed 1",
    },
  ]);
  await send(win, "press 1");
  const pressed = await claudeTurn(win, cli, 2, { noCard: true });
  await evidence("real-02-press-1.json", pressed.computer);
  const [before, click, after] = pressed.computer;
  assert(
    click.unresolved === undefined && click.result && !click.result.isError,
    `The button was not pressed: ${JSON.stringify({
      unresolved: click.unresolved,
      result: click.result,
      buttons: buttons(before).map((element) => element.label),
      read: {
        ...before.result,
        structuredContent: undefined,
        keys: Object.keys(structured(before)),
        tree: (structured(before).tree_markdown ?? "").slice(0, 600),
      },
    }).slice(0, 2500)}`,
  );
  assert(
    display(after) !== display(before) && display(after).endsWith("1"),
    `The press did not land: display ${display(before)} -> ${display(after)}`,
  );
  await win.getByText("real: pressed 1").first().waitFor({ timeout: 15_000 });
  await evidence("real-02-after-press.png");
  console.log(
    `acceptance: AX press on "1" landed in pid ${targetPid}: display ${display(before) || "(empty)"} -> ${display(after)}`,
  );

  const observedPress = (state, digit) => {
    const token = buttons(state).find((button) => button.label === digit)?.element_token;
    assert(token, "Missing observed Calculator button " + digit);
    return { name: "click", arguments: { pid: targetPid, element_token: token } };
  };
  // --- Stop mid-turn: the next real input is refused, and the display proves it.
  let calls = (await cli.computerCalls()).length;
  await cli.script([
    {
      computer: [read, press("2")],
      holdMs: 30_000,
      afterSignal: [read, observedPress(after, "3"), read],
    },
  ]);
  await send(win, "press 2 and keep going until I stop you");
  await waitFor(
    async () => (await cli.computerCalls()).length >= calls + 2,
    "the held turn's press",
  );
  await win.getByRole("button", { name: /^(停止|Stop)$/ }).click();
  const stopped = await waitFor(async () => {
    const made = (await cli.computerCalls()).slice(calls);
    return made.filter((call) => call.phase === "after-signal").length === 3 ? made : undefined;
  }, "the stopped turn's last calls");
  await evidence("real-03-stop.json", stopped);
  const [, second, afterSecond, refused, afterRefused] = stopped;
  assert(
    second.result &&
      !second.result.isError &&
      refusal(afterSecond) === "app-permission" &&
      refusal(refused) === "session-cancelled" &&
      refusal(afterRefused) === "app-permission",
    "Stopped Claude turn retained app access",
  );
  await claudeTurn(win, cli, 3);
  await evidence("real-03-stopped.png");

  // === A Codex session on the same real driver (app-server protocol: an
  // `mcpToolCall` item, then an approval elicitation naming no tool).
  await win
    .locator("aside")
    .getByRole("button", { name: /acceptance-project.*(新对话|new)/i })
    .click();
  await selectModel(win, CODEX_MODEL);
  await permissionMode(/默认权限|Default/);

  // Default mode obtains an application grant at the proxy.
  await cli.scriptCodex([{ computer: [read, press("4"), read], text: "real codex: pressed 4" }]);
  await send(win, "codex, press 4");
  const codexPressed = await codexTurn(1);
  await evidence("real-04-codex-press-4.json", codexPressed);
  const [codexBefore, codexClick, codexAfter] = codexPressed.computer;
  assert(
    codexPressed.computerTools.includes("click") &&
      !codexPressed.computerTools.includes("page") &&
      codexClick.asked &&
      codexClick.answer === "accept" &&
      codexClick.result &&
      !codexClick.result.isError &&
      display(codexBefore) === display(after) + "2" &&
      display(codexAfter) === display(codexBefore) + "4",
    `The approved Codex press did not land: ${display(codexBefore)} -> ${display(codexAfter)}; ${JSON.stringify(codexClick).slice(0, 1500)}`,
  );
  await win.getByText("real codex: pressed 4").first().waitFor({ timeout: 15_000 });
  console.log(
    `acceptance: Codex default mode used its application grant; AX press landed: ${display(codexBefore)} -> ${display(codexAfter)}`,
  );

  const appGrant = await win.evaluate(async () =>
    (await globalThis.codeshell.computerUse.status()).applicationGrants.find(
      (g) => g.bundle === "com.apple.calculator",
    ),
  );
  assert(appGrant, "Calculator application grant is missing");
  await win.evaluate((id) => globalThis.codeshell.computerUse.revokeApp(id), appGrant.id);
  await app.evaluate(() => {
    globalThis.denyFixtureGrant = true;
  });
  await cli.scriptCodex([
    { computer: [observedPress(codexAfter, "5")], text: "real codex: denied" },
  ]);
  await send(win, "codex, press 5");
  const codexDenied = await codexTurn(2);
  await evidence("real-05-codex-deny.json", codexDenied);
  assert(
    refusal(codexDenied.computer[0]) === "app-permission",
    "The declined application grant did not block the press",
  );
  await win.getByText("real codex: denied").first().waitFor({ timeout: 15_000 });
  await app.evaluate(() => {
    globalThis.denyFixtureGrant = false;
  });

  // Stop mid-turn (full access, so nothing asks): the next press is refused.
  await permissionMode(/完全访问权限|Full access/);
  calls = (await cli.computerCalls()).length;
  await cli.scriptCodex([
    {
      computer: [read, press("6")],
      holdMs: 30_000,
      afterSignal: [read, observedPress(codexAfter, "7"), read],
    },
  ]);
  await send(win, "codex, press 6 and keep going until I stop you");
  await waitFor(async () => (await cli.computerCalls()).length >= calls + 2, "Codex's held press");
  await win.getByRole("button", { name: /^(停止|Stop)$/ }).click();
  const codexStopped = await waitFor(async () => {
    const made = (await cli.computerCalls()).slice(calls);
    return made.filter((call) => call.phase === "after-signal").length === 3 ? made : undefined;
  }, "the stopped Codex turn's last calls");
  await evidence("real-06-codex-stop.json", codexStopped);
  const [, sixth, afterSixth, seventh, afterSeventh] = codexStopped;
  assert(
    sixth.result &&
      !sixth.result.isError &&
      refusal(afterSixth) === "app-permission" &&
      refusal(seventh) === "session-cancelled" &&
      refusal(afterSeventh) === "app-permission",
    "Stopped Codex turn retained app access",
  );
  await codexTurn(3);
  await cli.scriptCodex([{ computer: [read], text: "real codex: verified stop" }]);
  await send(win, "read the calculator after stopping");
  const verified = await codexTurn(4);
  assert(
    display(verified.computer[0]) === display(codexAfter) + "6",
    "A stopped press changed the calculator display",
  );
  await win.getByText("real codex: verified stop").first().waitFor({ timeout: 15_000 });
  console.log(
    "acceptance: a new turn verified that both stopped presses left the display unchanged",
  );

  const batch = {
    name: "run_steps",
    arguments: {
      pid: targetPid,
      window_id: windowId,
      steps: ["8", "9"].map((name) => ({ click: { role: "button", name } })),
      observe: {},
    },
  };
  await cli.scriptCodex([{ computer: [batch, read], text: "real codex: verified batch" }]);
  await send(win, "press 8 and 9 together and verify the result");
  const batched = await codexTurn(5);
  await evidence("real-07-run-steps.json", batched.computer);
  assert(
    batched.computer[0]?.result &&
      !batched.computer[0].result.isError &&
      display(batched.computer[1]) === display(verified.computer[0]) + "89",
    "The real driver did not apply both scoped batch steps",
  );
  await win.getByText("real codex: verified batch").first().waitFor({ timeout: 15000 });
  console.log(
    "acceptance: run_steps executed both scoped actions and the calculator confirmed the resulting digits",
  );

  const observations = await app.evaluate(() => globalThis.fixturePresentation);
  await evidence("real-calculator-presentation.json", observations);
  assert(
    observations.some(
      (event) => event.pid === targetPid && event.windowId === windowId && event.visibility,
    ),
    "The window tracker did not report the owned calculator window",
  );
  const nativeAims = observations.filter((event) => event.source === "native-cursor");
  const elementAims = observations.filter((event) => event.source === "element");
  console.log(
    `acceptance: --no-overlay reported ${nativeAims.length} native destinations and ${elementAims.length} observed element destinations`,
  );
  assert(
    nativeAims.length || elementAims.length,
    "No cursor destination reached the presentation channel",
  );

  // === set_value into a native text view of a TextEdit instance started here.
  if (companion) {
    const hidden = observations.some(
      (event) =>
        event.pid === targetPid && event.windowId === windowId && event.visibility === "hidden",
    );
    const visibleCard = await companion.evaluate(
      () => globalThis.fixtureSawBackgroundCard === true,
    );
    await evidence("real-calculator-background-card.json", { hidden, visibleCard });
    assert(
      !hidden || visibleCard,
      "The window tracker reported a hidden target but the companion showed no background card",
    );
  }
  if (editorSkipped && (operatorTyping || exerciseInput)) throw new Error(editorSkipped);
  if (editorSkipped) console.log(`acceptance: set_value skipped — ${editorSkipped}`);
  else await setValueInOwnEditor();

  if (process.argv.includes("--browser-fixtures")) {
    const { verifyRealBrowserFixtures } = await import("./real-computer-browser-fixtures.mjs");
    await permissionMode(/完全访问权限|Full access/);
    let turnCount = (await cli.codexEvents()).filter((e) => e.event === "scripted-turn").length;
    const invoke = async (computer, title) => {
      const text = "fixture: " + title;
      await cli.scriptCodex([{ computer, text }]);
      await send(win, title);
      const turn = await codexTurn(++turnCount);
      await win.getByText(text, { exact: true }).first().waitFor({ timeout: 15_000 });
      return turn.computer;
    };
    await verifyRealBrowserFixtures({
      home: isolated.home,
      async saveInBuiltIn(url, value) {
        await selectModel(win, "claude-code/sonnet");
        const text = "fixture: saved through the built-in browser";
        const count = (await cli.invocations()).length;
        const tools = [
          { name: "browser_navigate", arguments: { url, show: "hidden" } },
          { name: "browser_observe", arguments: {} },
          {
            name: "browser_act",
            arguments: { action: "type", text: value },
            refFrom: { call: 1, name: "Fixture draft" },
          },
          { name: "browser_observe", arguments: {} },
          {
            name: "browser_act",
            arguments: { action: "click" },
            refFrom: { call: 3, name: "Save fixture" },
          },
        ];
        await cli.script([{ tools, text }]);
        const start = performance.now();
        await send(win, text);
        const turn = await claudeTurn(win, cli, count + 1, { noCard: true });
        await evidence(
          "built-in-browser-steps.json",
          turn.tools.map(({ name, status, body }) => {
            let result;
            try {
              result = JSON.parse(body).result?.content?.[0]?.text;
            } catch {
              /* The fixture can return a plain-text missing-ref diagnostic. */
            }
            return { name, status, output: (result ?? body ?? "").slice(0, 1400) };
          }),
        );
        assert(turn.tools.length === tools.length, "The built-in form sequence did not finish");
        return {
          tools: turn.tools.map((t) => t.name),
          elapsedMs: Math.round(performance.now() - start),
        };
      },
      invoke,
      run,
      pids,
      waitFor,
      assert,
      evidence,
    });
  }
  assert(errors.length === 0, `Renderer errors: ${errors.map((e) => e.message).join("; ")}`);
  console.log("CodeShell external computer use real-driver acceptance: passed");
} catch (error) {
  if (app) {
    const facts = await app
      .evaluate(() => ({
        choices: globalThis.fixtureGrantChoices,
        events: globalThis.fixturePresentation,
      }))
      .catch(() => undefined);
    if (facts) await evidence("real-failure-presentation.json", facts);
  }
  await evidence("real-failure.png").catch(() => undefined);
  throw error;
} finally {
  await stopApp(TARGET, targetPid).catch(() => undefined);
  await stopApp(EDITOR, editorPid).catch(() => undefined);
  const appPid = await app?.evaluate(() => process.pid).catch(() => undefined);
  await app?.close().catch(() => undefined);
  if (appPid) {
    // The helper and daemon end with their owner; say so if they did not.
    for (let i = 0; i < 50 && (await pids("-f", `cs-cua-${appPid}-`)).length; i++) await pause(100);
    const left = await pids("-f", `cs-cua-${appPid}-`);
    if (left.length) {
      console.error(`The helper or driver outlived the app: ${left.join(", ")}`);
      process.exitCode = 1;
    }
  }
  await confirmGone(TARGET, targetPid);
  await confirmGone(EDITOR, editorPid);
  await isolated.cleanup();
}
