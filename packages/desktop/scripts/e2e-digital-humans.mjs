/*
 * Real Electron digital-human library smoke.
 *
 * Seeds two profiles, one installed Skill, and one team under an isolated
 * CodeShell home. Opens the production digital-human studio and verifies the
 * library, capability details, editor, System Prompt, Skills, Memory, teams,
 * empty market, desktop layout, and narrow layout. Optional screenshots are written when
 * CODESHELL_DIGITAL_HUMANS_SCREENSHOT_DIR is set.
 */
/* global document, getComputedStyle, window */
import { seedFixtureProjects } from "./workbench-directory-fixture.mjs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { installWorkbenchReadFixture } from "./workbench-read-fixture.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assert,
  assertOfflinePluginBootstrapHeld,
  captureRendererErrors,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  navigateSettingsMenu,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(__dirname, "..");
const isolated = await makeIsolatedElectronHome("codeshell-digital-humans-e2e-");
const screenshotFlag = process.argv.indexOf("--screenshot-dir");
const screenshotDir =
  screenshotFlag >= 0
    ? process.argv[screenshotFlag + 1]
    : process.env.CODESHELL_DIGITAL_HUMANS_SCREENSHOT_DIR;
const fixtureProjectPath = join(isolated.home, "digital-human-lab");
let app;
let win;
let settingsSwitchPreviewText;

const projectSettingsPath = join(fixtureProjectPath, ".code-shell", "settings.json");
const projectSettingsBytes = () =>
  readFile(projectSettingsPath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
const switchReview = () => win.getByTestId("profile-switch-preview");
async function cancelSwitchReview() {
  const review = switchReview();
  await review.waitFor({ state: "visible" });
  const text = await review.innerText();
  assert(!text.includes(profiles[0].mainInstruction), "Impact review exposed instruction body");
  await review.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await review.waitFor({ state: "hidden" });
  return text;
}

const profiles = [
  {
    name: "researcher",
    label: "Research Analyst",
    description: "Finds evidence, compares sources, and reports uncertainty.",
    basePreset: "general",
    plugins: [],
    skills: ["web-research"],
    mcp: [],
    agents: [],
    mainInstruction: "Research carefully and cite the evidence you use.",
    portableMemory: true,
  },
  {
    name: "reviewer",
    label: "Critical Reviewer",
    description: "Challenges assumptions and checks conclusions before delivery.",
    basePreset: "general",
    plugins: [],
    skills: ["critical-review", "media-use"],
    mcp: [],
    agents: [],
    mainInstruction: "Review work for correctness, risk, and missing evidence.",
    portableMemory: false,
  },
];

async function seedFixture() {
  await mkdir(isolated.codeShellHome, { recursive: true });
  await mkdir(fixtureProjectPath, { recursive: true });
  await writeFile(join(fixtureProjectPath, "CODESHELL.md"), "# Fixture instructions\n");
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    `${JSON.stringify({ autoUpdates: false }, null, 2)}\n`,
    { mode: 0o600 },
  );
  // Main otherwise clones the seed marketplaces and installs core plugins
  // (git subprocesses the fixture network guard cannot stop). Landing during
  // the recovery review, that changes the capability inventory, the adopt CAS
  // correctly reports "stale", and the review dialog stays open.
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  await seedFixtureProjects(isolated, [{ path: fixtureProjectPath, name: "Digital Human Lab" }]);
  for (const profile of profiles) {
    const directory = join(isolated.codeShellHome, "profiles", profile.name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "profile.json"), `${JSON.stringify(profile, null, 2)}\n`, {
      mode: 0o600,
    });
  }
  const skillDirectory = join(isolated.codeShellHome, "skills", "web-research");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(
    join(skillDirectory, "SKILL.md"),
    [
      "---",
      "name: web-research",
      "description: Find and compare trustworthy sources.",
      "---",
      "",
      "# Web research",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  // A real workspace can expose dozens of project-owned Skills. Seed enough
  // to cross the editor's preview cap so the E2E catches regressions that
  // expand every inherited Skill into an unwieldy wall of badges.
  for (let index = 1; index <= 12; index += 1) {
    const name = `project-helper-${String(index).padStart(2, "0")}`;
    const directory = join(fixtureProjectPath, ".agents", "skills", name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "SKILL.md"),
      [
        "---",
        `name: ${name}`,
        `description: Project helper ${index}.`,
        "---",
        "",
        `# ${name}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
  }
  const teamDirectory = join(isolated.codeShellHome, "digital-human-teams", "research-review");
  await mkdir(teamDirectory, { recursive: true });
  await writeFile(
    join(teamDirectory, "team.json"),
    `${JSON.stringify(
      {
        id: "research-review",
        name: "Research & Review",
        description: "Research first, then independently review the result.",
        members: profiles.map((profile) => profile.name),
        mode: "divide",
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
}

async function assertNoHorizontalOverflow(win, label) {
  const metrics = await win.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));
  assert(
    metrics.content <= metrics.viewport + 1,
    `${label} overflowed horizontally: content=${metrics.content}, viewport=${metrics.viewport}`,
  );
}

async function assertVisibleButtonsNamed(win, label) {
  const unnamed = await win.locator("button:visible").evaluateAll((buttons) =>
    buttons
      .filter((button) => {
        const name =
          button.getAttribute("aria-label") ??
          button.getAttribute("title") ??
          button.textContent ??
          "";
        return name.trim().length === 0;
      })
      .map((button) => button.outerHTML.slice(0, 240)),
  );
  assert(unnamed.length === 0, `${label} has unnamed visible buttons: ${unnamed.join(" | ")}`);
}

async function settleRenderer(win) {
  await win.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise((resolveFrame) => {
      const requestFrame = document.defaultView?.requestAnimationFrame;
      if (!requestFrame) {
        resolveFrame();
        return;
      }
      requestFrame(() => requestFrame(resolveFrame));
    });
  });
}

async function screenshot(win, filename) {
  if (!screenshotDir) return;
  await win.waitForTimeout(300);
  await settleRenderer(win);
  const output = join(screenshotDir, filename);
  await win.screenshot({ path: output, animations: "disabled", scale: "css" });
  console.log(`digital-human visual: ${output}`);
}

async function checkResponsiveLayouts(id, heading) {
  for (const [width, height] of [
    [1280, 820],
    [820, 760],
    [390, 760],
  ]) {
    await win.setViewportSize({ width, height });
    for (const dark of [false, true]) {
      await win.evaluate((value) => document.documentElement.classList.toggle("dark", value), dark);
      await settleRenderer(win);
      await assertNoHorizontalOverflow(win, `${id} ${width}px`);
      const overflow = await win.evaluate(() =>
        Array.from(document.querySelectorAll("div, section, article, main, ul, pre"))
          .filter((node) => {
            const style = getComputedStyle(node);
            return (
              node.getClientRects().length > 0 &&
              node.clientWidth > 0 &&
              ["auto", "scroll"].includes(style.overflowX) &&
              node.scrollWidth > node.clientWidth + 1
            );
          })
          .map((node) => ({
            tag: node.tagName,
            className: node.className,
            width: node.clientWidth,
            scrollWidth: node.scrollWidth,
          })),
      );
      assert(
        overflow.length === 0,
        `${id} ${width}px internal overflow: ${JSON.stringify(overflow)}`,
      );
      const box = await win
        .getByRole("heading", { name: heading, level: 1, exact: true })
        .boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width + 1, `${id} heading fits ${width}px`);
      await screenshot(win, `${id}-${width}${dark ? "-dark" : ""}.png`);
    }
  }
  await win.setViewportSize({ width: 1440, height: 960 });
  await win.evaluate(() => document.documentElement.classList.remove("dark"));
  console.log(`PASS: ${id} light/dark layouts at 1280, 820, and 390px`);
}

async function checkReviewedLinkSource() {
  const projectRoot = await realpath(fixtureProjectPath);
  const target = await win.evaluate(async (path) => {
    const project = (await window.codeshell.projectRegistry.list()).find((p) =>
      p.roots.some((r) => r.path === path),
    );
    if (!project) throw Error("Missing owned Link fixture project");
    return { projectId: project.id };
  }, projectRoot);
  const id = "fixture-repositories",
    ref = "owned-link-review";
  const source = {
    id,
    kind: "link",
    enabled: true,
    label: "Owned repositories",
    credentialRef: ref,
    adapterConfig: { providerId: "github", action: "list_repositories", params: { limit: 1 } },
  };
  await writeFile(
    join(isolated.codeShellHome, "sources.json"),
    JSON.stringify({ version: 1, sources: [source] }),
    { mode: 0o600 },
  );
  const settings = JSON.parse((await projectSettingsBytes()) ?? "{}");
  settings.sources = [{ sourceId: id, scopes: ["github:list_repositories"], readPolicy: "ask" }];
  await writeFile(projectSettingsPath, JSON.stringify(settings), { mode: 0o600 });
  const save = async (grant, token) => {
    const secret = JSON.stringify({ accessToken: token, expiresAt: "2099-01-01T00:00:00Z" });
    await writeFile(
      join(dirname(projectSettingsPath), "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          {
            id: ref,
            type: "oauth",
            label: "Owned link",
            secret: "plain:" + secret,
            meta: {
              linkProvider: "github",
              linkExecutionRuntime: "server",
              linkExecutionBackend: "remote",
              linkRemoteState: "connected",
              linkRemoteGrantId: grant,
              linkCapabilityIds: ["github.list_repositories"],
              linkLastVerifiedAt: "2026-10-09T00:00:00Z",
            },
          },
        ],
      }),
      { mode: 0o600 },
    );
  };
  const preview = () =>
    win.evaluate((request) => window.codeshell.previewProfileSwitch(request, null), target);
  await save("fixture-grant-alpha", "synthetic-bearer-alpha");
  const reviewed = await preview();
  assert(
    reviewed.sources.after.some((s) => s.sourceId === id && s.status === "ok"),
    "Host preview lost its approved Link action",
  );
  assert(
    !/fixture-grant|synthetic-bearer|owned-link-review/.test(JSON.stringify(reviewed)),
    "Host preview disclosed internal credential data",
  );
  await save("fixture-grant-alpha", "synthetic-bearer-beta");
  assert(
    (await preview()).revision === reviewed.revision,
    "Bearer rotation invalidated an unchanged Link grant",
  );
  await save("fixture-grant-beta", "synthetic-bearer-beta");
  const prior = await projectSettingsBytes();
  const adoption = await win.evaluate(
    ({ target, revision }) => window.codeshell.adoptProfileSwitch(target, null, revision),
    { target, revision: reviewed.revision },
  );
  assert(
    adoption.status === "stale" && (await projectSettingsBytes()) === prior,
    "Changed Link grant applied an old review",
  );
  console.log("PASS: Host Link source preview and grant revision with native credential authority");
}

async function checkProjectConfiguration(projectButton) {
  const target = await win.evaluate(
    async (paths) => {
      const projects = await window.codeshell.projectRegistry.list();
      const project = projects.find((entry) =>
        entry.roots.some((root) => paths.includes(root.path)),
      );
      if (!project)
        throw new Error(`Isolated fixture project was not registered: ${JSON.stringify(projects)}`);
      return { projectId: project.id, rootId: project.primaryRootId };
    },
    [fixtureProjectPath, await realpath(fixtureProjectPath)],
  );
  await app.evaluate(({ ipcMain }, fixtureTarget) => {
    const editor = ipcMain._invokeHandlers.get("shell:openInEditor");
    if (!editor) throw new Error("Project fixture IPC handlers were not ready");
    const fixture = { ...fixtureTarget, fail: true, reads: [], opens: 0, editor };
    fixture.switchHandlers = [];
    fixture.switchEnabled = false;
    fixture.switchRecords = [];
    fixture.switchOverflow = false;
    fixture.lastPreviewRevision = null;
    fixture.lastAdoptRevision = null;
    for (const [channel, kind] of [
      ["profiles:previewSwitch", "preview"],
      ["profiles:adoptSwitch", "adopt"],
    ]) {
      const original = ipcMain._invokeHandlers.get(channel);
      if (typeof original !== "function") continue;
      fixture.switchHandlers.push({ channel, original });
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, function (...args) {
        let record = null;
        try {
          if (
            fixture.switchEnabled &&
            args[1]?.projectId === fixture.projectId &&
            Object.keys(args[1]).length === 1 &&
            args[2] === null
          ) {
            if (fixture.switchRecords.length < 20) {
              record = { kind, state: "pending", started: Date.now(), elapsedMs: 0, error: null };
              fixture.switchRecords.push(record);
              if (kind === "adopt")
                fixture.lastAdoptRevision = /^[a-f0-9]{64}$/.test(args[3]) ? args[3] : null;
            } else fixture.switchOverflow = true;
          }
        } catch {}
        const observe = (result, rejected) => {
          try {
            if (!record) return;
            record.elapsedMs = Math.min(60_000, Math.max(0, Date.now() - record.started));
            if (rejected) {
              record.state = "rejected";
              record.error = result?.status === 409 ? 409 : result?.status === 503 ? 503 : "other";
            } else if (kind === "preview") {
              record.state = "previewed";
              fixture.lastPreviewRevision = /^[a-f0-9]{64}$/.test(result?.revision)
                ? result.revision
                : null;
            } else {
              record.state = ["adopted", "stale"].includes(result?.status)
                ? result.status
                : "unexpected";
            }
          } catch {}
        };
        let result;
        try {
          result = Reflect.apply(original, this, args);
        } catch (error) {
          observe(error, true);
          throw error;
        }
        try {
          // Observe settlement without replacing the promise returned to Electron.
          result.then(
            (value) => observe(value, false),
            (error) => observe(error, true),
          );
        } catch {}
        return result;
      });
    }
    globalThis.__projectConfigFixture = fixture;
    globalThis.__workbenchFixtureReads.set("files/exists", ({ owner, rootId, path }, forward) => {
      if (
        owner.projectId === fixture.projectId &&
        rootId === fixture.rootId &&
        ["CODESHELL.md", "CLAUDE.md", "AGENTS.md"].includes(path)
      ) {
        fixture.reads.push({ projectId: owner.projectId, rootId, path });
        if (fixture.fail) throw new Error("synthetic project instruction read failure");
      }
      return forward();
    });
    ipcMain.removeHandler("shell:openInEditor");
    ipcMain.handle("shell:openInEditor", () => {
      fixture.opens += 1;
      throw new Error("External editors must stay closed during the project configuration fixture");
    });
  }, target);
  try {
    await projectButton.click({ button: "right" });
    await win.getByRole("menuitem", { name: "项目配置", exact: true }).click();
    await win.getByRole("heading", { name: "项目概览", level: 1, exact: true }).waitFor();
    const overview = win.getByRole("navigation", { name: "项目配置模块", exact: true });
    for (const name of [/^基础设置/, /^扩展能力/, /^环境与连接/])
      await overview.getByRole("heading", { name, level: 2 }).waitFor();
    assert(
      (await overview.getByRole("button", { name: "外观", exact: true }).count()) === 0,
      "Project overview omits global-only appearance settings",
    );
    await checkResponsiveLayouts("project-config-overview", "项目概览");
    const openInstructions = overview.getByRole("button", { name: "指令文件", exact: true });
    await openInstructions.focus();
    await openInstructions.press("Enter");
    const heading = win.getByRole("heading", { name: "指令文件", level: 1, exact: true });
    await heading.waitFor();
    assert(
      await heading.evaluate((node) => node === document.activeElement),
      "Project overview navigation moves focus into the selected module",
    );
    const instructions = win.getByRole("region", { name: "项目指令", exact: true });
    await instructions
      .getByRole("alert")
      .filter({ hasText: "synthetic project instruction read failure" })
      .waitFor();
    assert(
      (await instructions.getByText("尚未确认文件状态", { exact: true }).count()) === 3,
      "Failed file checks leave explicit unknown states",
    );
    for (const file of ["CODESHELL.md", "CLAUDE.md", "AGENTS.md"])
      assert(
        await instructions
          .getByRole("button", { name: `在编辑器打开 ${file}`, exact: true })
          .isDisabled(),
        "Unknown instruction files cannot be opened as if their status were known",
      );
    await screenshot(win, "project-config-instructions-error.png");
    await app.evaluate(() => {
      globalThis.__projectConfigFixture.fail = false;
    });
    const retry = instructions.getByRole("button", { name: "重新检查", exact: true });
    await retry.focus();
    await retry.press("Enter");
    await instructions.getByRole("alert").waitFor({ state: "hidden" });
    await instructions.getByText("文件已存在", { exact: true }).waitFor();
    assert(
      (await instructions.getByText("文件不存在", { exact: true }).count()) === 2,
      "Retry confirms both missing compatibility files",
    );
    assert(
      await retry.evaluate((node) => node === document.activeElement),
      "File-check retry retains keyboard focus",
    );
    assert(
      await instructions
        .getByRole("button", { name: "在编辑器打开 CODESHELL.md", exact: true })
        .isEnabled(),
      "Known instruction file action is available",
    );
    await checkResponsiveLayouts("project-config-instructions", "指令文件");
    const counts = await app.evaluate(() => ({
      reads: globalThis.__projectConfigFixture.reads.length,
      opens: globalThis.__projectConfigFixture.opens,
    }));
    assert(
      counts.reads === 6 && counts.opens === 0,
      `Only two read-only checks ran: ${JSON.stringify(counts)}`,
    );
    const brokenDirectory = join(isolated.codeShellHome, "profiles", "broken-default");
    await mkdir(brokenDirectory, { recursive: true });
    await writeFile(join(brokenDirectory, "profile.json"), "{ broken-fixture-definition");
    await mkdir(dirname(projectSettingsPath), { recursive: true });
    const currentSettings = JSON.parse((await projectSettingsBytes()) ?? "{}");
    currentSettings.profile = { active: "broken-default", preset: "general", overrides: {} };
    await writeFile(projectSettingsPath, JSON.stringify(currentSettings));
    await app
      .evaluate(() => {
        globalThis.__projectConfigFixture.switchEnabled = true;
      })
      .catch(() => undefined);
    await win
      .getByRole("navigation", { name: /设置导航|Settings navigation/i })
      .getByRole("button", { name: /^数字人$|^Digital humans$/i })
      .click();
    const recovery = win.getByTestId("profile-switch-recovery");
    await recovery.waitFor({ state: "visible" });
    const damagedSettings = await projectSettingsBytes();
    await recovery.getByRole("button", { name: /取消项目默认|Clear project default/i }).click();
    await switchReview()
      .getByText(/未知（旧定义不可用）|Unknown \(old definition unavailable\)/)
      .first()
      .waitFor();
    await screenshot(win, "digital-human-switch-preview-unavailable.png");
    await cancelSwitchReview();
    assert(
      (await projectSettingsBytes()) === damagedSettings,
      "Damaged-default recovery cancellation wrote settings",
    );
    await recovery.getByRole("button", { name: /取消项目默认|Clear project default/i }).click();
    await switchReview()
      .getByRole("button", { name: /确认采用|Apply reviewed change/i })
      .click();
    try {
      await switchReview().waitFor({ state: "hidden" });
    } catch (error) {
      try {
        const bounded = async (promise) => {
          let timer;
          try {
            return await Promise.race([
              promise.catch(() => null),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), 1_000);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        const [ipc, dom, settings] = await Promise.all([
          bounded(
            app.evaluate(() => {
              const fixture = globalThis.__projectConfigFixture;
              return {
                handlers: fixture.switchHandlers.length,
                overflow: fixture.switchOverflow,
                records: fixture.switchRecords.map((record) => ({
                  kind: record.kind,
                  state: record.state,
                  elapsedMs:
                    record.state === "pending"
                      ? Math.min(60_000, Math.max(0, Date.now() - record.started))
                      : record.elapsedMs,
                  error: record.error,
                })),
                revisionEqual:
                  fixture.lastPreviewRevision !== null && fixture.lastAdoptRevision !== null
                    ? fixture.lastPreviewRevision === fixture.lastAdoptRevision
                    : null,
              };
            }),
          ),
          bounded(
            win.evaluate(() => {
              const review = document.querySelector('[data-testid="profile-switch-preview"]');
              const apply = [...(review?.querySelectorAll("button") ?? [])].find((button) =>
                /确认采用|Apply reviewed change/i.test(button.textContent ?? ""),
              );
              return {
                visible: !!review?.getClientRects().length,
                alert: !!review?.querySelector('[role="alert"]'),
                disabled: apply ? apply.disabled : null,
              };
            }),
          ),
          bounded(
            projectSettingsBytes().then((bytes) => {
              let profile = null;
              try {
                profile = bytes !== null && Object.hasOwn(JSON.parse(bytes), "profile");
              } catch {}
              return { profile, bytesUnchanged: bytes === damagedSettings };
            }),
          ),
        ]);
        console.error(
          "digital-human recovery diagnostics:",
          JSON.stringify({ ipc, dom, settings }),
        );
      } catch {}
      throw error;
    }
    await recovery.waitFor({ state: "hidden" });
    await app
      .evaluate(() => {
        globalThis.__projectConfigFixture.switchEnabled = false;
      })
      .catch(() => undefined);
    const researcherRow = win.locator("main li").filter({ hasText: "Research Analyst" });
    const beforeSwitch = await projectSettingsBytes();
    await researcherRow.getByRole("button", { name: /设为项目默认|Set project default/i }).click();
    settingsSwitchPreviewText = await cancelSwitchReview();
    assert(
      (await projectSettingsBytes()) === beforeSwitch,
      "Settings preview cancellation wrote project settings",
    );
    await win.getByRole("button", { name: "返回应用", exact: true }).click();
    await projectButton.waitFor({ state: "visible" });
    console.log(
      "PASS: project configuration groups, scoped file-check retry, keyboard focus, and no external editor",
    );
  } finally {
    await app.evaluate(({ ipcMain }) => {
      const fixture = globalThis.__projectConfigFixture;
      for (const { channel, original } of fixture.switchHandlers) {
        try {
          ipcMain.removeHandler(channel);
          ipcMain.handle(channel, original);
        } catch {}
      }
      globalThis.__workbenchFixtureReads.delete("files/exists");
      ipcMain.removeHandler("shell:openInEditor");
      ipcMain.handle("shell:openInEditor", fixture.editor);
      delete globalThis.__projectConfigFixture;
    });
  }
}

async function checkDigitalHumanLibraryLayouts() {
  const search = win.getByRole("searchbox", { name: "搜索数字人或团队", exact: true });
  for (const [id, tabName] of [
    ["mine", /我的数字人|My digital humans/i],
    ["teams", /数字人团队|Teams/i],
    ["market", /数字人广场|Market/i],
  ]) {
    await win.getByRole("tab", { name: tabName }).click();
    await search.fill("no-match-synthetic-ui-filter");
    const clear = win.getByRole("button", { name: "清除搜索", exact: true }).first();
    await clear.focus();
    await clear.press("Enter");
    assert(
      (await search.inputValue()) === "" &&
        (await search.evaluate((node) => node === document.activeElement)),
      `${id} search clear restores the field and focus`,
    );
    await checkResponsiveLayouts(`digital-humans-${id}`, "数字人");
  }
  await win.getByRole("tab", { name: /我的数字人|My digital humans/i }).click();
  console.log("PASS: digital-human library search clearing across mine, teams, and market");
}

try {
  await seedFixture();
  // Install deny-all network guards before Main/Core imports, and inherit the
  // same guard into any Node worker. This UI fixture never needs a remote origin.
  const networkGuard = join(isolated.home, "deny-network.cjs");
  await writeFile(
    networkGuard,
    `const deny = () => { throw new Error("Digital-human fixture forbids network"); };
globalThis.fetch = async () => deny();
for (const name of ["node:http", "node:https"]) {
  const transport = require(name);
  transport.request = deny;
  transport.get = deny;
}
require("node:module").syncBuiltinESMExports();
`,
  );
  app = await launchCodeShellElectron({
    appDir,
    home: isolated.home,
    userDataDir: isolated.userDataDir,
    mainBootstrap: networkGuard,
    env: { NODE_OPTIONS: `--require ${networkGuard}` },
  });
  win = await findCodeShellWindow(app);
  await app.evaluate(installWorkbenchReadFixture);
  await win.reload();
  const rendererErrors = captureRendererErrors(win);
  await win.setViewportSize({ width: 1_440, height: 960 });
  await win.locator("#root").waitFor({ state: "visible", timeout: 20_000 });
  const fixtureProject = win
    .locator("aside")
    .getByRole("button", { name: "Digital Human Lab", exact: true });
  await fixtureProject.waitFor({ state: "visible", timeout: 20_000 });
  await fixtureProject.click();
  const trustDialog = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /信任此项目|Trust this project/i }) });
  const trustDialogOpened = await trustDialog
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  if (trustDialogOpened) {
    await trustDialog.getByRole("button", { name: /信任并继续|Trust and continue/i }).click();
    await trustDialog.waitFor({ state: "hidden" });
  }

  await checkProjectConfiguration(fixtureProject);

  const navButton = win.locator("aside").getByRole("button", { name: /数字人|Digital humans/i });
  await navButton.waitFor({ state: "visible", timeout: 20_000 });
  await navButton.click();
  await win
    .getByRole("heading", { level: 1, name: /数字人|Digital humans/i })
    .waitFor({ state: "visible", timeout: 20_000 });
  await win.getByRole("tab", { name: /我的数字人|My digital humans/i }).waitFor({
    state: "visible",
  });

  await win.getByText("Research Analyst", { exact: true }).waitFor({ state: "visible" });
  await win.getByText("Critical Reviewer", { exact: true }).waitFor({ state: "visible" });
  await win.getByText(/Skills 已就绪|Skills ready/i).waitFor({ state: "visible" });
  await win.getByText(/缺少 2 个 Skills|2 Skill.*missing/i).waitFor({ state: "visible" });
  await assertNoHorizontalOverflow(win, "digital-human profiles");
  await assertVisibleButtonsNamed(win, "digital-human profiles");
  assert(
    (await win.getByText("general", { exact: true }).count()) === 0,
    "the CodeShell runtime preset leaked into the digital-human library",
  );
  await screenshot(win, "digital-humans-mine.png");

  await checkDigitalHumanLibraryLayouts();

  const search = win.getByRole("searchbox", { name: /搜索数字人或团队|Search digital humans/i });
  await search.fill("Critical");
  await win.getByText("Critical Reviewer", { exact: true }).waitFor({ state: "visible" });
  assert(
    (await win.getByText("Research Analyst", { exact: true }).count()) === 0,
    "digital-human search did not filter an unrelated profile",
  );
  await search.fill("");
  await win.getByText("Research Analyst", { exact: true }).waitFor({ state: "visible" });
  await search.blur();

  await win
    .getByRole("button", { name: /^创建数字人$|^Create digital human$/i })
    .first()
    .click();
  let dialog = win.getByRole("dialog");
  await dialog
    .getByRole("heading", { name: /^创建数字人$|^Create digital human$/i })
    .waitFor({ state: "visible" });
  await dialog.locator("#digital-human-label").fill("Evidence Writer");
  await dialog.locator("#digital-human-summary").fill("Turns research into a traceable brief.");
  await dialog.locator("#digital-human-id").fill("evidence-writer");
  await dialog.getByRole("button", { name: /System Prompt/i }).click();
  await dialog
    .locator("#digital-human-instruction")
    .fill("Write a concise brief. Separate sourced facts from inference.");
  await dialog.getByRole("button", { name: /配置 Skills|Skills/i }).click();
  await dialog
    .getByRole("button", { name: /web-research.*未选择|web-research.*not selected/i })
    .click();
  await dialog.getByRole("button", { name: /保存数字人|Save digital human/i }).click();
  await dialog.waitFor({ state: "hidden" });
  const createdProfileCard = win.locator('[data-digital-human-card="evidence-writer"]');
  await createdProfileCard.waitFor({ state: "visible" });
  await createdProfileCard.getByText(/Skills 已就绪|Skills ready/i).waitFor({ state: "visible" });
  const createdDefinition = JSON.parse(
    await readFile(
      join(isolated.codeShellHome, "profiles", "evidence-writer", "profile.json"),
      "utf8",
    ),
  );
  assert(
    createdDefinition.basePreset === "general",
    "a new digital human did not receive CodeShell's internal runtime base",
  );

  await createdProfileCard
    .getByRole("button", { name: /Evidence Writer/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /^删除$|^Delete$/i }).click();
  const deleteProfileReview = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /删除数字人|Delete digital human/i }) });
  await deleteProfileReview.waitFor({ state: "visible" });
  await deleteProfileReview.getByRole("button", { name: /^删除$|^Delete$/i }).click();
  await deleteProfileReview.waitFor({ state: "hidden" });
  await createdProfileCard.waitFor({ state: "hidden" });

  const researcherCard = win.locator('[data-digital-human-card="researcher"]');
  const openResearcherMenu = async () => {
    await researcherCard
      .getByRole("button", { name: /Research Analyst/ })
      .last()
      .click();
  };

  await openResearcherMenu();
  assert(
    (await win.getByRole("menuitem", { name: /导出定义|Export definition/i }).count()) === 0,
    "rare definition export was still exposed as a digital-human card action",
  );
  await win.getByRole("menuitem", { name: /查看详情|View details/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog.getByText(/已配置的能力|Configured capabilities/i).waitFor({ state: "visible" });
  await dialog.getByText("web-research", { exact: false }).first().waitFor({ state: "visible" });
  await dialog.getByText(/已安装|Installed/i).waitFor({ state: "visible" });
  await screenshot(win, "digital-human-detail.png");
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await openResearcherMenu();
  await win.getByRole("menuitem", { name: /^编辑$|^Edit$/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: /System Prompt/i }).click();
  const systemPrompt = dialog.locator("#digital-human-instruction");
  await systemPrompt.waitFor({ state: "visible" });
  assert(
    (await systemPrompt.inputValue()).includes("Research carefully"),
    "System Prompt editor did not load the profile instruction",
  );
  await screenshot(win, "digital-human-editor-prompt.png");
  await dialog.getByRole("button", { name: /运行设置|Settings/i }).click();
  assert(
    await dialog.getByRole("switch", { name: /可移植记忆|Portable memory/i }).isChecked(),
    "portable-memory setting did not round-trip into the editor",
  );
  assert(
    !(await dialog.getByRole("switch", { name: /独占工作面|Exclusive/i }).isChecked()),
    "exclusive-capability setting changed unexpectedly",
  );
  assert(
    (await dialog.locator("#digital-human-preset").count()) === 0 &&
      (await dialog.locator("#digital-human-version").count()) === 0,
    "runtime-only preset/version fields leaked into the digital-human editor",
  );
  await screenshot(win, "digital-human-editor-settings.png");
  await dialog.getByRole("button", { name: /配置 Skills|Skills/i }).click();
  await dialog.getByText("web-research", { exact: false }).first().waitFor({ state: "visible" });
  await dialog.getByText(/另有 4 个|4 more/i).waitFor({ state: "visible" });
  assert(
    (await dialog.getByText(/^project-helper-\d+$/).count()) === 8,
    "the editor expanded more than the inherited-Skill preview limit",
  );
  await screenshot(win, "digital-human-editor-skills.png");
  await assertVisibleButtonsNamed(win, "digital-human editor");
  await win.setViewportSize({ width: 700, height: 900 });
  await assertNoHorizontalOverflow(win, "digital-human editor narrow viewport");
  await screenshot(win, "digital-human-editor-mobile.png");
  await win.setViewportSize({ width: 1_440, height: 960 });
  await dialog.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await dialog.waitFor({ state: "hidden" });

  const reviewerCard = win.locator('[data-digital-human-card="reviewer"]');
  await reviewerCard
    .getByRole("button", { name: /Critical Reviewer/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /^编辑$|^Edit$/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.getByRole("button", { name: /配置 Skills|Skills/i }).click();
  const skillRepo = dialog.locator("#digital-human-skill-repo");
  await skillRepo.waitFor({ state: "visible" });
  const saveAndInstall = dialog.getByRole("button", {
    name: /保存并安装|Save and install/i,
  });
  assert(await saveAndInstall.isDisabled(), "save-and-install was enabled without a trusted repo");
  await skillRepo.fill("heygen-com/hyperframes");
  assert(
    await saveAndInstall.isDisabled(),
    "save-and-install was enabled before every missing Skill had a trusted source",
  );
  const mediaSkillRepo = dialog.locator("#digital-human-skill-repo-1");
  await mediaSkillRepo.fill("openai/media-skills");
  assert(
    await saveAndInstall.isEnabled(),
    "save-and-install stayed disabled after every missing Skill had a trusted source",
  );
  await saveAndInstall.click();
  const installReview = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /补齐数字人依赖|Install digital-human/i }) });
  await installReview.waitFor({ state: "visible" });
  await installReview.getByText(/npx --yes skills@\S+ add/i).waitFor({ state: "visible" });
  await installReview.getByText(/heygen-com\/hyperframes/i).waitFor({ state: "visible" });
  await installReview.getByText(/openai\/media-skills/i).waitFor({ state: "visible" });
  assert(
    await win.getByTestId("digital-human-save-install").isDisabled(),
    "save-and-install became actionable again while its install review was still active",
  );
  await screenshot(win, "digital-human-editor-install.png");
  await installReview.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await installReview.waitFor({ state: "hidden" });
  await dialog.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await dialog.waitFor({ state: "hidden" });

  // Saved install sources must stay editable. A bad repository should not
  // leave the user trapped behind a retry-only action.
  await reviewerCard
    .getByRole("button", { name: /Critical Reviewer/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /^编辑$|^Edit$/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.getByRole("button", { name: /配置 Skills|Skills/i }).click();
  await dialog.locator("#digital-human-skill-repo").waitFor({ state: "visible" });
  assert(
    (await dialog.locator("#digital-human-skill-repo").inputValue()) === "heygen-com/hyperframes",
    "the saved Critical Review source was not pre-filled for editing",
  );
  assert(
    (await dialog.locator("#digital-human-skill-repo-1").inputValue()) === "openai/media-skills",
    "the saved media-use source was not pre-filled for editing",
  );
  await dialog.locator("#digital-human-skill-repo").fill("reviewco/reviewer-skills");
  await dialog.getByRole("button", { name: /^保存数字人$|^Save digital human$/i }).click();
  await dialog.waitFor({ state: "hidden" });

  await reviewerCard
    .getByRole("button", { name: /Critical Reviewer/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /^编辑$|^Edit$/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.getByRole("button", { name: /配置 Skills|Skills/i }).click();
  assert(
    (await dialog.locator("#digital-human-skill-repo").inputValue()) === "reviewco/reviewer-skills",
    "changing a saved Skill source did not survive reopening the editor",
  );
  await dialog.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await dialog.waitFor({ state: "hidden" });

  await reviewerCard
    .getByRole("button", { name: /Critical Reviewer/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /编辑长期记忆|Edit long-term memory/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.getByText(/当前未注入|Not currently injected/i).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: /启用长期记忆|Enable long-term memory/i }).click();
  await dialog.getByText(/参与工作时生效|Used while working/i).waitFor({ state: "visible" });
  await screenshot(win, "digital-human-memory-enabled.png");
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await reviewerCard
    .getByRole("button", { name: /Critical Reviewer/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /编辑长期记忆|Edit long-term memory/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.getByText(/参与工作时生效|Used while working/i).waitFor({ state: "visible" });
  assert(
    (await dialog
      .getByRole("button", { name: /启用长期记忆|Enable long-term memory/i })
      .count()) === 0,
    "enabling portable memory did not refresh the digital-human library",
  );
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await win.evaluate(async () => {
    await globalThis.window.codeshell.saveMemory({
      level: "profile",
      scope: "user",
      profileName: "researcher",
      name: "evidence-standard",
      description: "Keep every important claim traceable.",
      type: "user",
      content: "Cite primary sources and clearly label uncertainty.",
    });
  });
  await openResearcherMenu();
  await win.getByRole("menuitem", { name: /编辑长期记忆|Edit long-term memory/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.waitFor({ state: "visible" });
  await dialog
    .getByText(/这里保存的是这个数字人的长期经验|digital human's long-term experience/i)
    .waitFor({ state: "visible" });
  assert(
    (await dialog.getByRole("button", { name: /整理区|Workspace/i }).count()) === 0,
    "profile memory exposed the non-functional Dream workspace",
  );
  const evidenceMemory = dialog.getByRole("button", { name: /evidence-standard/i });
  await evidenceMemory.waitFor({ state: "visible" });
  await evidenceMemory.click();
  const originalMemoryContent = "Cite primary sources and clearly label uncertainty.";
  await dialog.getByText(originalMemoryContent, { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: /^编辑$|^Edit$/i }).click();
  const memoryContent = dialog.getByRole("textbox", { name: /记忆内容|Memory content/i });
  await memoryContent.fill(`${originalMemoryContent} Record the publication date.`);
  await dialog.getByRole("button", { name: /^保存$|^Save$/i }).click();
  await dialog
    .getByText(`${originalMemoryContent} Record the publication date.`, { exact: true })
    .waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: /新建|New/i }).click();
  await dialog.getByRole("textbox", { name: /记忆名称|Memory name/i }).fill("temporary-note");
  await dialog
    .getByRole("textbox", { name: /记忆内容|Memory content/i })
    .fill("This entry verifies create and delete.");
  await dialog.getByRole("button", { name: /^保存$|^Save$/i }).click();
  const temporaryMemory = dialog.getByRole("button", { name: /temporary-note/i });
  await temporaryMemory.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: /^删除$|^Delete$/i }).click();
  const deleteMemoryReview = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /删除记忆|Delete memory/i }) });
  await deleteMemoryReview.waitFor({ state: "visible" });
  await deleteMemoryReview.getByRole("button", { name: /^删除$|^Delete$/i }).click();
  await deleteMemoryReview.waitFor({ state: "hidden" });
  await temporaryMemory.waitFor({ state: "hidden" });
  await dialog
    .getByText(`${originalMemoryContent} Record the publication date.`, { exact: true })
    .waitFor({ state: "visible" });
  await assertVisibleButtonsNamed(win, "digital-human memory");
  await screenshot(win, "digital-human-memory.png");
  await evidenceMemory.click();
  await dialog.getByRole("button", { name: /^编辑$|^Edit$/i }).click();
  await memoryContent.fill("This draft must not disappear without confirmation.");
  await win.keyboard.press("Escape");
  const discardMemoryReview = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /放弃记忆修改|Discard memory changes/i }) });
  await discardMemoryReview.waitFor({ state: "visible" });
  await screenshot(win, "digital-human-memory-unsaved-guard.png");
  await discardMemoryReview.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await discardMemoryReview.waitFor({ state: "hidden" });
  assert(
    (await memoryContent.inputValue()) === "This draft must not disappear without confirmation.",
    "cancelling the memory discard prompt lost the draft",
  );
  await win.keyboard.press("Escape");
  await discardMemoryReview.waitFor({ state: "visible" });
  await discardMemoryReview.getByRole("button", { name: /放弃修改|Discard changes/i }).click();
  await dialog.waitFor({ state: "hidden" });

  await win.getByRole("tab", { name: /数字人团队|Teams/i }).click();
  await win.getByText("Research & Review", { exact: true }).waitFor({ state: "visible" });
  await win.getByText("Research Analyst", { exact: true }).waitFor({ state: "visible" });
  await win.getByText("Critical Reviewer", { exact: true }).waitFor({ state: "visible" });
  await win.getByText(/^(独立单聊|Separate chats)$/i).waitFor({ state: "visible" });
  await assertNoHorizontalOverflow(win, "digital-human teams");
  await screenshot(win, "digital-humans-teams.png");

  // The first deliberate selection in a new team becomes lead. Check
  // against the real browser form, including Radix's hidden native select.
  await win.getByRole("button", { name: /^创建团队$|^Create team$/i }).click();
  const editor = win.locator("[data-team-editor]");
  await editor.locator("#digital-human-team-name").fill("Draft review");
  const pickLead = editor.locator('[data-team-option="reviewer"]');
  await pickLead.click();
  await editor.locator('[data-team-option="researcher"]').click();
  assert(
    (await editor.getByRole("combobox").innerText()).includes("Critical Reviewer"),
    "team editor lost its first chosen lead",
  );
  const saveTeam = editor.locator('button[type="submit"]');
  assert(await saveTeam.isEnabled(), "flexible team requires a step");
  await screenshot(win, "digital-human-team-quickstart.png");
  await win.setViewportSize({ width: 700, height: 550 });
  await editor.locator('[data-team-template="check"]').click();
  const task = editor.locator("#team-step-0");
  assert((await task.inputValue()).trim(), "one-person review template has no instruction");
  assert(await task.evaluate((field) => document.activeElement === field), "focus missed added step");
  await assertNoHorizontalOverflow(win, "narrow workflow editor");
  await win.waitForFunction(() => {
    const button = document.querySelector('[data-team-editor] button[type="submit"]');
    if (!button) return false;
    const rect = button.getBoundingClientRect();
    return rect.top > 0 && rect.bottom < window.innerHeight &&
      button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  });
  await screenshot(win, "digital-human-team-setup-short.png");
  await pickLead.click();
  assert(await saveTeam.isDisabled(), "a workflow without its lead remained actionable");
  await win.keyboard.press("Escape");
  const discardNewTeam = win.getByRole("dialog").filter({
    has: win.getByRole("heading", { name: /放弃团队修改|Discard team changes/i }),
  });
  await discardNewTeam.getByRole("button", { name: /放弃修改|Discard changes/i }).click();
  await editor.waitFor({ state: "hidden" });
  await win.setViewportSize({ width: 1_440, height: 960 });

  const teamCard = win.locator('[data-digital-human-team-card="research-review"]');
  await teamCard.getByRole("button", { name: "Research & Review", exact: true }).click();
  dialog = win.getByRole("dialog");
  await dialog.locator('[data-team-mode="separate"]').filter({ hasText: /独立单聊|Separate chats/i }).waitFor({ state: "visible" });
  await screenshot(win, "digital-human-team-detail.png");
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await teamCard
    .getByRole("button", { name: /Research & Review/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /编辑团队|Edit team/i }).click();
  dialog = win.getByRole("dialog");
  await dialog
    .getByRole("heading", { name: /编辑数字人团队|Edit digital-human team/i })
    .waitFor({ state: "visible" });
  const teamPlaybook = dialog.getByRole("textbox", {
    name: /协作规则|Collaboration rules/i,
  });
  assert(await teamPlaybook.isEnabled(), "a leadless team could not author shared rules");
  await teamPlaybook.fill("Every member must state evidence and risks.");
  await dialog.getByRole("combobox", { name: /团长|Lead/i }).click();
  await win.getByRole("option", { name: "Research Analyst", exact: true }).click();
  const addStep = dialog.getByRole("button", { name: /添加步骤|Add step/i });
  await addStep.click();
  assert(await dialog.getByRole("button", { name: /保存团队|Save team/i }).isDisabled(),
    "an empty workflow step was accepted");
  const firstTask = "Identify claims that still need evidence.";
  const secondTask = "Check the revised claims against the sources.";
  await dialog.locator("#team-step-0").fill(secondTask);
  await addStep.click();
  await dialog.locator("#team-step-1").fill(firstTask);
  await dialog.getByRole("button", { name: /上移第 2 步|Move step 2 up/i }).click();
  assert((await dialog.locator("#team-step-0").inputValue()) === firstTask, "step order was lost");
  await screenshot(win, "digital-human-team-workflow.png");
  const playbookText =
    "Research Analyst gathers evidence, then sends the draft to Critical Reviewer for an independent check.";
  await teamPlaybook.fill(playbookText);
  await screenshot(win, "digital-human-team-editor.png");
  await dialog.getByRole("button", { name: /保存团队|Save team/i }).click();
  await dialog.waitFor({ state: "hidden" });
  await teamCard.getByText(/团长协调|Lead coordinates/i).waitFor({ state: "visible" });

  await teamCard
    .getByRole("button", { name: /Research & Review/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /查看详情|View details/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.locator('[data-team-mode="group"]').waitFor({ state: "visible" });
  await dialog.locator("[data-team-coordinator]").filter({ hasText: /团长|Lead/i }).waitFor({ state: "visible" });
  await dialog.getByText(playbookText, { exact: true }).waitFor({ state: "visible" });
  await dialog.getByText(firstTask, { exact: true }).waitFor({ state: "visible" });
  await dialog.getByText(secondTask, { exact: true }).waitFor({ state: "visible" });
  await screenshot(win, "digital-human-team-configured.png");
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await teamCard
    .getByRole("button", { name: /Research & Review/ })
    .last()
    .click();
  await win.getByRole("menuitem", { name: /编辑团队|Edit team/i }).click();
  dialog = win.getByRole("dialog");
  const guardedPlaybook = dialog.getByRole("textbox", {
    name: /协作规则|Collaboration rules/i,
  });
  assert((await dialog.locator("#team-step-1").inputValue()) === secondTask,
    "reopened workflow did not preserve the saved order");
  await guardedPlaybook.fill(`${playbookText} Unsaved guard.`);
  await win.keyboard.press("Escape");
  const discardTeamReview = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /放弃团队修改|Discard team changes/i }) });
  await discardTeamReview.waitFor({ state: "visible" });
  await discardTeamReview.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await discardTeamReview.waitFor({ state: "hidden" });
  assert(
    (await guardedPlaybook.inputValue()).endsWith("Unsaved guard."),
    "cancelling the team discard prompt lost the draft",
  );
  await win.keyboard.press("Escape");
  await discardTeamReview.waitFor({ state: "visible" });
  await discardTeamReview.getByRole("button", { name: /放弃修改|Discard changes/i }).click();
  await dialog.waitFor({ state: "hidden" });

  await win.getByRole("tab", { name: /数字人广场|Market/i }).click();
  await win
    .getByText(/广场暂无内置数字人|No built-in digital humans/i)
    .waitFor({ state: "visible" });
  const repoInput = win.getByPlaceholder("owner/repo");
  await repoInput.waitFor({ state: "visible" });
  await repoInput.fill("owner/repo;rm -rf /");
  await win.getByText(/不要粘贴命令|not a command/i).waitFor({ state: "visible" });
  assert(
    await win.getByRole("button", { name: /^添加$|^Add$/i }).isDisabled(),
    "an unsafe digital-human repository source was still actionable",
  );
  await screenshot(win, "digital-human-repo-invalid.png");
  await repoInput.fill("");
  await assertNoHorizontalOverflow(win, "digital-human empty market");
  await screenshot(win, "digital-humans-market-empty.png");

  await win.getByRole("button", { name: /管理仓库|Manage repos/i }).click();
  const repoSettingsNavigation = win.getByRole("navigation", {
    name: /设置导航|Settings navigation/i,
  });
  const digitalHumanSettingsNav = repoSettingsNavigation.getByRole("button", {
    name: /^数字人$|^Digital humans$/i,
  });
  await digitalHumanSettingsNav.waitFor({ state: "visible" });
  assert(
    (await digitalHumanSettingsNav.getAttribute("aria-current")) === "page",
    "Manage repos opened Settings without selecting the Digital humans module",
  );
  await win
    .getByRole("heading", { name: /数字人库|Digital human library/i })
    .waitFor({ state: "visible" });
  await win
    .getByText(/^数字人仓库$|^Digital-human repos$/i)
    .first()
    .waitFor({ state: "visible" });
  await screenshot(win, "digital-human-repo-settings-deep-link.png");
  await win.getByRole("button", { name: /返回应用|Back to app/i }).click();
  await navButton.click();

  await win.setViewportSize({ width: 700, height: 900 });
  await win
    .getByRole("heading", { level: 1, name: /数字人|Digital humans/i })
    .waitFor({ state: "visible" });
  await search.waitFor({ state: "visible" });
  for (const tabName of [
    /数字人广场|Market/i,
    /我的数字人|My digital humans/i,
    /数字人团队|Teams/i,
  ]) {
    await win.getByRole("tab", { name: tabName }).waitFor({ state: "visible" });
  }
  await win.getByRole("tab", { name: /数字人广场|Market/i }).click();
  await win
    .getByText(/广场暂无内置数字人|No built-in digital humans/i)
    .waitFor({ state: "visible" });
  await assertNoHorizontalOverflow(win, "digital-human market narrow layout");
  await screenshot(win, "digital-humans-market-mobile.png");
  await win.getByRole("tab", { name: /数字人团队|Teams/i }).click();
  await win.getByText("Research & Review", { exact: true }).waitFor({ state: "visible" });
  await assertNoHorizontalOverflow(win, "digital-human narrow layout");
  await screenshot(win, "digital-humans-mobile.png");

  await win.setViewportSize({ width: 1_440, height: 960 });
  await win.getByRole("tab", { name: /我的数字人|My digital humans/i }).click();
  await openResearcherMenu();
  await win.getByRole("menuitem", { name: /设为项目默认|Set project default/i }).click();
  const beforeSwitch = await projectSettingsBytes();
  const studioReviewText = await cancelSwitchReview();
  assert(
    studioReviewText === settingsSwitchPreviewText,
    "Existing Settings and Studio entry points showed different impact reviews",
  );
  assert(
    (await projectSettingsBytes()) === beforeSwitch,
    "Studio preview cancellation wrote project settings",
  );
  await openResearcherMenu();
  await win.getByRole("menuitem", { name: /设为项目默认|Set project default/i }).click();
  await switchReview().waitFor({ state: "visible" });
  const profileFile = join(isolated.codeShellHome, "profiles", "researcher", "profile.json");
  const changedProfile = JSON.parse(await readFile(profileFile, "utf8"));
  changedProfile.mainInstruction += " Fresh definition for stale review.";
  await writeFile(profileFile, JSON.stringify(changedProfile));
  await switchReview()
    .getByRole("button", { name: /确认采用|Apply reviewed change/i })
    .click();
  await switchReview()
    .getByRole("alert")
    .filter({ hasText: /已刷新影响|review has refreshed/i })
    .waitFor();
  assert((await projectSettingsBytes()) === beforeSwitch, "A stale review wrote project settings");
  await screenshot(win, "digital-human-switch-preview-stale.png");
  await switchReview()
    .getByRole("button", { name: /确认采用|Apply reviewed change/i })
    .click();
  await switchReview().waitFor({ state: "hidden" });
  await researcherCard.getByText(/项目默认|Project default/i).waitFor({ state: "visible" });
  await screenshot(win, "digital-human-project-default.png");
  await openResearcherMenu();
  await win.getByRole("menuitem", { name: /取消项目默认|Clear project default/i }).click();
  await switchReview()
    .getByText(/无默认数字人|No default \(/i)
    .waitFor();
  await switchReview()
    .getByRole("button", { name: /确认采用|Apply reviewed change/i })
    .click();
  await switchReview().waitFor({ state: "hidden" });
  await researcherCard.getByText(/项目默认|Project default/i).waitFor({ state: "hidden" });

  // The old default can be the only library entry, and an invalid entry is
  // omitted by discovery. Recovery must remain reachable from the empty Studio.
  const savedDefinitions = await Promise.all(
    profiles.map((profile) =>
      readFile(join(isolated.codeShellHome, "profiles", profile.name, "profile.json"), "utf8"),
    ),
  );
  for (const profile of profiles)
    await writeFile(
      join(isolated.codeShellHome, "profiles", profile.name, "profile.json"),
      "{ unavailable-fixture",
    );
  const emptySettings = JSON.parse((await projectSettingsBytes()) ?? "{}");
  emptySettings.profile = { active: "broken-default", preset: "general", overrides: {} };
  await writeFile(projectSettingsPath, JSON.stringify(emptySettings));
  // Disk edits are not an automatic library refresh. Reload the real renderer
  // so this fixture enters the empty-library state through normal discovery.
  await win.reload();
  await win.locator("#root").waitFor({ state: "visible" });
  await navButton.click();
  const emptyRecovery = win.getByTestId("profile-switch-recovery");
  await emptyRecovery.waitFor({ state: "visible" });
  assert(
    (await win.locator("[data-digital-human-card]").count()) === 0,
    "Recovery fixture library was not empty",
  );
  const emptyBefore = await projectSettingsBytes();
  await emptyRecovery.getByRole("button", { name: /取消项目默认|Clear project default/i }).click();
  await cancelSwitchReview();
  assert(
    (await projectSettingsBytes()) === emptyBefore,
    "Empty-library recovery cancellation wrote settings",
  );
  await emptyRecovery.getByRole("button", { name: /取消项目默认|Clear project default/i }).click();
  await switchReview()
    .getByRole("button", { name: /确认采用|Apply reviewed change/i })
    .click();
  await switchReview().waitFor({ state: "hidden" });
  await emptyRecovery.waitFor({ state: "hidden" });
  for (let index = 0; index < profiles.length; index++)
    await writeFile(
      join(isolated.codeShellHome, "profiles", profiles[index].name, "profile.json"),
      savedDefinitions[index],
    );
  await win.reload();
  await win.locator("#root").waitFor({ state: "visible" });
  await navButton.click();
  await researcherCard.waitFor({ state: "visible" });

  await researcherCard.getByRole("button", { name: /^开始使用$|^Start using$/i }).click();
  const sessionProfileIdentity = win.getByRole("button", {
    name: /查看当前数字人：Research Analyst|View current digital human: Research Analyst/i,
  });
  await sessionProfileIdentity.waitFor({ state: "visible" });
  await screenshot(win, "digital-human-session-bound.png");

  await sessionProfileIdentity.click();
  await win.getByRole("menuitem", { name: /更换数字人|Change digital human/i }).hover();
  await win.getByRole("menuitemradio", { name: "Critical Reviewer", exact: true }).click();
  const switchInstallReview = win
    .getByRole("dialog")
    .filter({ has: win.getByRole("heading", { name: /补齐数字人依赖|Install digital-human/i }) });
  await switchInstallReview.waitFor({ state: "visible" });
  await switchInstallReview.getByRole("button", { name: /^取消$|^Cancel$/i }).click();
  await switchInstallReview.waitFor({ state: "hidden" });
  await sessionProfileIdentity.waitFor({ state: "visible" });

  await sessionProfileIdentity.click();
  await win.getByRole("menuitem", { name: /^使用项目默认|^Use project default/i }).click();
  await sessionProfileIdentity.waitFor({ state: "hidden" });
  await win.getByRole("button", { name: /^会话操作$|^Session actions$/i }).waitFor();
  await screenshot(win, "digital-human-session-unbound.png");

  for (const [name, description] of [
    ["critical-review", "Independently challenge a draft before delivery."],
    ["media-use", "Inspect and use media assets during review."],
  ]) {
    const projectSkillDirectory = join(fixtureProjectPath, ".agents", "skills", name);
    await mkdir(projectSkillDirectory, { recursive: true });
    await writeFile(
      join(projectSkillDirectory, "SKILL.md"),
      ["---", `name: ${name}`, `description: ${description}`, "---", "", `# ${name}`, ""].join(
        "\n",
      ),
      { mode: 0o600 },
    );
  }
  await navButton.click();
  await win.getByRole("tab", { name: /数字人团队|Teams/i }).click();
  await teamCard.getByRole("button", { name: /^开始使用团队$|^Start using team$/i }).click();
  await sessionProfileIdentity.waitFor({ state: "visible" });
  const projectSessionList = win.locator("aside");
  const firstTeamSession = projectSessionList.getByRole("button", {
    name: /Research & Review · Research Analyst/,
  });
  if (!(await firstTeamSession.isVisible())) await fixtureProject.click();
  await projectSessionList
    .getByRole("button", { name: /Research & Review · Research Analyst/ })
    .waitFor({ state: "visible" });
  const toggleResearch = projectSessionList.locator("[data-toggle-team]");
  await toggleResearch.first().click();
  await projectSessionList
    .getByRole("button", { name: /Research & Review · Critical Reviewer/ })
    .waitFor({ state: "visible" });
  const teamNav = win.locator("[data-team-sessions]");
  const group = win.locator('[data-team-conversation="group"]');
  const groupSend = group.getByRole("button", { name: /^(发送|Send)$/ });
  // Simulate a runtime without Session messaging while keeping the actual
  // model list unchanged. No Session submissions are intercepted or required.
  const limitDelegation = (limited) =>
    app.evaluate((_, on) => {
      const key = "session-v2/sessions/runtimeCapabilities";
      const reads = globalThis.__workbenchFixtureReads;
      if (!on) return void reads.delete(key);
      reads.set(key, ({ hostId, includeSessionMessages }, forward) => {
        if (!includeSessionMessages) return forward();
        return {
          hostId,
          capabilities: {
            permissionModes: ["default"], goal: false, answerRunningGoal: false,
            append: false, quickChat: false, effort: false, compact: false,
            handoff: false, sessionMessages: false,
          },
        };
      });
    }, limited);
  const toGroup = teamNav.getByRole("button", { name: /返回群聊|Back to team chat/i });
  const roster = teamNav.locator("[data-team-members]");
  const panel = win.locator("[data-team-panel]");
  const closePanel = panel.getByRole("button", { name: /关闭成员视图|Close member view/i });
  const reviewer = panel.getByRole("button", { name: /查看 Critical Reviewer 的进展|Preview Critical Reviewer/i });
  const composer = win.locator('[data-theme-surface="composer"] textarea:visible').first();
  await group.locator('[data-team-welcome="group"]').waitFor();
  assert(await composer.inputValue() === "", "summoning a team prefilled the composer");
  await screenshot(win, "digital-human-team-welcome.png");
  await composer.fill("Check the sources first");
  await teamNav.getByRole("button", { name: /2 步工作流|2 workflow steps/i }).click();
  await panel.getByText(firstTask, { exact: true }).waitFor({ state: "visible" });
  await assertNoHorizontalOverflow(win, "team conversation");
  await screenshot(win, "digital-human-team-sessions.png");
  await roster.click();
  await reviewer.click();
  await panel.locator("[data-team-inspection]").waitFor();
  assert(await group.isVisible(), "preview replaced team chat");
  assert(await composer.inputValue() === "Check the sources first", "preview reset the lead draft");
  await screenshot(win, "digital-human-team-preview.png");
  await panel.locator("[data-team-open-private]").click();
  await win.locator('[data-team-welcome="private"]').waitFor();
  assert(await composer.inputValue() === "", "lead draft leaked into member chat");
  await composer.fill("Reviewer only");
  await toGroup.click();
  await group.waitFor();
  assert(await composer.inputValue() === "Check the sources first", "lost lead draft on return");
  await roster.click();
  await reviewer.click();
  await panel.locator("[data-team-open-private]").click();
  await toGroup.waitFor();
  assert(await composer.inputValue() === "Reviewer only", "lost direct draft on return");
  await limitDelegation(true);
  await toGroup.click();
  await group.getByText(/分步工作流需要跨会话派单|workflow requires cross-Session/i).waitFor();
  assert(await groupSend.isDisabled(), "unsupported workflow can still submit");
  assert(await composer.inputValue() === "Check the sources first", "model check lost team draft");
  await screenshot(win, "digital-human-team-model.png");
  await limitDelegation(false);

  // Relaunch the same team without ordered steps. Mentioning a teammate
  // must edit this lead's unsent draft only, including after a tab switch.
  await navButton.click();
  await win.getByRole("tab", { name: /数字人团队|Teams/i }).click();
  await teamCard.getByRole("button", { name: /Research & Review/ }).last().click();
  await win.getByRole("menuitem", { name: /编辑团队|Edit team/i }).click();
  dialog = win.getByRole("dialog");
  await dialog.getByRole("button", { name: /删除第 2 步|Delete step 2/i }).click();
  await dialog.getByRole("button", { name: /删除第 1 步|Delete step 1/i }).click();
  await dialog.getByRole("button", { name: /保存团队|Save team/i }).click();
  await dialog.waitFor({ state: "hidden" });
  await teamCard.getByRole("button", { name: /^开始使用团队$|^Start using team$/i }).click();
  await group.waitFor();
  assert(await composer.inputValue() === "", "relaunch inherited an earlier lead draft");
  await group.locator('[data-team-ordinal="2"]').waitFor();
  for (const toggle of await toggleResearch.all()) {
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  }
  for (const kind of ["group", "direct"]) {
    const labels = await projectSessionList.locator(`[data-sidebar-team="${kind}"]`).allTextContents();
    assert(labels.some((text) => text.includes("#1")) && labels.some((text) => text.includes("#2")),
      `same-name ${kind} launches need distinct labels`);
  }
  await composer.fill("Check the evidence");
  await group.getByRole("button", { name: /提及 Critical Reviewer|Mention Critical Reviewer/i }).click();
  const mentioned = "Check the evidence @Critical Reviewer ";
  assert(await composer.inputValue() === mentioned, "mention changed or sent the lead's draft");
  await screenshot(win, "digital-human-team-mention.png");
  // Accept immediately when the option is visible, then open a fresh query.
  await composer.fill("Read @Rev");
  const reviewOption = win.getByRole("option", { name: /Critical Reviewer/i });
  await reviewOption.waitFor();
  // A focus restoration can reset the native caret without changing the
  // visible picker. Accept the range the user actually sees highlighted.
  await composer.evaluate(field => field.setSelectionRange(0, 0));
  await composer.press("Tab");
  const tabChoice = await composer.inputValue();
  assert(tabChoice === "Read @Critical Reviewer ", "Tab missed a visible member: " + JSON.stringify(tabChoice));
  await reviewOption.waitFor({ state: "hidden" });
  await composer.fill("Verify @Crit");
  await win.getByRole("option", { name: /Critical Reviewer/i }).waitFor();
  await screenshot(win, "digital-human-team-picker.png");
  await composer.press("Enter");
  const selectedMember = "Verify @Critical Reviewer ";
  const enterChoice = await composer.inputValue();
  assert(enterChoice === selectedMember, "keyboard mention did not insert the role: " + JSON.stringify(enterChoice));
  await roster.click();
  await reviewer.click();
  await panel.locator("[data-team-open-private]").click();
  await toGroup.waitFor();
  assert(await composer.inputValue() === "", "lead draft leaked into member chat");
  await limitDelegation(true);
  await toGroup.click();
  await group.waitFor();
  const unavailable = group.getByText(/当前只有团长会回复|Only the lead can reply/i);
  await unavailable.waitFor();
  assert(await groupSend.isEnabled(), "flexible team lost its lead-only chat");
  assert(!(await group.locator("[data-team-starter],[data-team-recipient]").count()),
    "unsupported runtime still offered teammate actions");
  assert(await composer.inputValue() === selectedMember, "capability change edited existing mention");
  await limitDelegation(false);
  await roster.click();
  await reviewer.click();
  await panel.locator("[data-team-open-private]").click();
  await toGroup.click();
  await unavailable.waitFor({ state: "hidden" });
  await group.locator("[data-team-recipient]").waitFor();
  assert(await composer.inputValue() === selectedMember, "team chat lost its own draft");
  await win.setViewportSize({ width: 700, height: 810 });
  await roster.click();
  await win.getByRole("dialog", { name: /团队协作|Team activity/ }).waitFor();
  await reviewer.click();
  await assertNoHorizontalOverflow(win, "narrow team preview");
  await screenshot(win, "digital-human-team-narrow.png");
  await closePanel.focus();
  await win.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  assert(await composer.inputValue() === selectedMember, "dismissing a preview changed team draft");
  await win.waitForFunction(() => document.activeElement?.hasAttribute("data-team-members"));
  await composer.fill("Verify");
  await roster.click();
  await reviewer.click();
  await panel.getByRole("button", { name: /提及 Critical Reviewer|Mention Critical Reviewer/i }).click();
  await panel.waitFor({ state: "hidden" });
  await win.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
  assert((await composer.inputValue()) === selectedMember, "narrow mention changed the wrong draft");
  await group.locator("[data-team-recipient]").click();
  assert((await composer.inputValue()).trim() === "Verify", "removing a recipient changed the task");
  await win.setViewportSize({ width: 1_440, height: 960 });

  await win.evaluate(async () => {
    await globalThis.window.codeshell.saveMemory({
      level: "user",
      scope: "user",
      name: "delivery-preference",
      description: "Keep final answers concise and actionable.",
      type: "feedback",
      content: "Lead with the outcome, then list only the decisions and next actions.",
    });
  });
  await navigateSettingsMenu(win, /^(设置|Settings)$/);
  const settingsNavigation = win.getByRole("navigation", {
    name: /设置导航|Settings navigation/i,
  });
  await settingsNavigation.getByRole("button", { name: /^记忆$|^Memory$/i }).click();
  const globalMemoryStore = win.getByRole("button", { name: /全局记忆|Global memory/i });
  await globalMemoryStore.waitFor({ state: "visible" });
  assert(
    (await win.getByText(/~\/\.code-shell\/memory/).count()) === 0,
    "the memory picker exposed its implementation path",
  );
  await globalMemoryStore.click();
  const globalMemoryEntry = win.getByRole("button", { name: /delivery-preference/i });
  await globalMemoryEntry.waitFor({ state: "visible" });
  await globalMemoryEntry.click();
  await win
    .getByText("Lead with the outcome, then list only the decisions and next actions.", {
      exact: true,
    })
    .waitFor({ state: "visible" });
  await screenshot(win, "memory-settings-workspace.png");
  await win.getByRole("button", { name: /自动整理|Auto-organized/i }).click();
  await globalMemoryEntry.waitFor({ state: "hidden" });
  await win.getByRole("button", { name: /长期记忆|Long-term memory/i }).click();
  await globalMemoryEntry.waitFor({ state: "visible" });

  await settingsNavigation.getByRole("button", { name: /^数字人$|^Digital humans$/i }).click();
  await win
    .getByRole("heading", { name: /数字人库|Digital human library/i })
    .waitFor({ state: "visible" });
  await win
    .locator("main")
    .getByText("Research Analyst", { exact: true })
    .first()
    .waitFor({ state: "visible" });
  await win
    .locator("main")
    .getByText(/本机已安装|Installed locally/i)
    .first()
    .waitFor({ state: "visible" });
  const advancedExport = win.getByText(/高级导出|Advanced export/i, { exact: true });
  await advancedExport.click();
  await win
    .locator("main")
    .getByRole("button", { name: /导出定义|Export definition/i })
    .first()
    .waitFor({ state: "visible" });
  await assertVisibleButtonsNamed(win, "digital-human settings");
  await screenshot(win, "digital-human-settings.png");

  assert(rendererErrors.length === 0, `renderer emitted ${rendererErrors.length} page error(s)`);
  await assertOfflinePluginBootstrapHeld(isolated.codeShellHome);
  await checkReviewedLinkSource();
  console.log("CodeShell Electron digital-human E2E: passed");
} catch (error) {
  if (win) {
    const headings = await win
      .getByRole("heading")
      .allTextContents()
      .catch(() => []);
    const tabs = await win
      .getByRole("tab")
      .allTextContents()
      .catch(() => []);
    console.error("digital-human E2E headings:", JSON.stringify(headings));
    console.error("digital-human E2E tabs:", JSON.stringify(tabs));
    if (screenshotDir) {
      await screenshot(win, "digital-humans-failure.png").catch(() => undefined);
    }
  }
  throw error;
} finally {
  await app?.close().catch(() => undefined);
  await isolated.cleanup();
}
