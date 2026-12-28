/**
 * What becomes of a panel's work while the files that authorize it cannot be read.
 *
 * Driven from panel-app-main.test.ts (the isolated Electron-mock process), so this file adds no
 * module mock. The settings and trust files, package install, bridge, task queue and native
 * tool are the real ones; only the window and the page are stand-ins.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installReviewedLocalPanelApp, previewLocalPanelApp } from "@cjhyy/code-shell-core";
import { panelAppElectronMock } from "./panel-app-electron-mock.js";

export interface UnreadableSettingsFixture {
  PanelAppBridge(): typeof import("../src/main/panel-app-bridge.js").PanelAppBridge;
  fakeGuest(id: number): { id: number; sent: Array<{ payload: Record<string, any> }> };
  bindBridgeGuest(guestId: number, overrides?: Record<string, unknown>): Promise<unknown>;
  panelGuestHandler(): (event: unknown, method: string, params?: unknown) => Promise<any>;
}

/** Works until it is told to finish. */
const TOOL = `import{existsSync,writeFileSync}from"node:fs";
let text="";process.stdin.setEncoding("utf8");for await(const c of process.stdin)text+=c;const{begun,finish}=JSON.parse(text);
writeFileSync(begun,String(process.pid));while(!existsSync(finish))await new Promise(r=>setTimeout(r,20));
console.log(JSON.stringify({type:"result",result:{done:true}}));`;

/** Half a file, as an editor or an unresolved merge leaves it. */
const HALF = '{"panelAppBindings": ["fixture"';
/** Longer than the settings are remembered plus one round of the checks running work goes through. */
const oneRound = () => new Promise((resolve) => setTimeout(resolve, 1_800));

interface ToolFiles {
  begun: string;
  finish: string;
}
/** The tool never ends by itself, so once this is true it finished or was stopped. */
function ended({ begun }: ToolFiles): boolean {
  try {
    return !process.kill(Number(readFileSync(begun, "utf8")), 0);
  } catch {
    return true;
  }
}

async function until(ready: () => unknown, what: string) {
  const deadline = Date.now() + 20_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function registerUnreadableSettingsScenarios(fixture: UnreadableSettingsFixture): void {
  let nextGuest = 500;

  async function arrange() {
    const service = await import("../src/main/panel-apps-service.js");
    const trust = await import("@cjhyy/code-shell-host/project-trust");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-unreadable-settings-")));
    const previous = { HOME: process.env.HOME, CODE_SHELL_HOME: process.env.CODE_SHELL_HOME };
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    process.env.HOME = join(root, "home");
    process.env.CODE_SHELL_HOME = join(root, "home", ".code-shell");
    panelAppElectronMock.userDataPath = join(root, "app-data");
    const source = join(root, "source"),
      project = join(root, "project"),
      settings = join(project, ".code-shell", "settings.json"),
      userSettings = join(root, "home", ".code-shell", "settings.json"),
      trustFile = join(root, "trust.json");
    for (const path of [
      join(source, ".codeshell-panel"),
      join(source, "app/tools"),
      join(project, ".code-shell"),
      join(root, "home", ".code-shell"),
      join(root, "app-data"),
    ])
      mkdirSync(path, { recursive: true });
    writeFileSync(join(source, "app/tools/tool.mjs"), TOOL);
    writeFileSync(join(source, "app/index.html"), "<!doctype html><body>Fixture</body>");
    writeFileSync(
      join(source, ".codeshell-panel/panel.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "fixture",
        title: { default: "Fixture" },
        version: "1.0.0",
        entry: "app/index.html",
        icon: "panel",
        placement: "right-dock",
        singleton: true,
        permissions: ["context.workspace", "process", "resources"],
        nativeEntries: {
          tool: {
            entry: "app/tools/tool.mjs",
            sha256: createHash("sha256").update(TOOL).digest("hex"),
          },
        },
      }),
    );
    const input = { kind: "dir" as const, path: source };
    const preview = await previewLocalPanelApp(input);
    const installed = await installReviewedLocalPanelApp(
      input,
      preview.reviewToken,
      new Date().toISOString(),
    );
    const save = (value: unknown) => {
      writeFileSync(settings, JSON.stringify(value));
      // Match a binding change through the desktop service, including its cache invalidation.
      service.invalidatePanelAppBindingGuard();
    };
    save({ panelAppBindings: ["fixture"] });
    trust.__setTrustFileForTest(trustFile);
    await trust.setTrust(project, "trusted");

    const bridge = new (fixture.PanelAppBridge())({
      isTrustedHost: (sender) => sender === (panelAppElectronMock.trustedSender as unknown),
      isWorkspaceTrusted: service.isPanelWorkspaceTrusted,
      isPanelAppBound: service.isPanelAppBoundToProject,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const [descriptor] = await service.listPanelApps(project, "en");
    const guest = fixture.fakeGuest(nextGuest++);
    bridge.registerGuest(
      guest as never,
      panelAppElectronMock.ownerWindow as never,
      { descriptor: descriptor!, root: installed.installPath, entry: installed.entry },
      project,
    );
    const bind = (busy = false) =>
      fixture.bindBridgeGuest(guest.id, {
        appDescriptorId: descriptor!.id,
        projectPath: project,
        cwd: project,
        busy,
      });
    await bind();
    const call = (method: string, params: unknown) =>
      fixture.panelGuestHandler()({ sender: guest }, method, params);
    async function start(name: string) {
      const files = { begun: join(root, `${name}-begun`), finish: join(root, `${name}-finish`) };
      const job = await call("tasks.start", {
        entry: "tool",
        input: { request: files },
        recovery: "retry",
      });
      return { id: job.id as string, files };
    }
    async function started(name: string) {
      const job = await start(name);
      await until(() => existsSync(job.files.begun), "the tool to begin");
      return job;
    }
    return {
      settings,
      userSettings,
      trustFile,
      project,
      trust,
      save,
      bind,
      call,
      start,
      started,
      task: (id: string) => call("tasks.get", { id }),
      /** What the page has heard of a task by itself, without asking for it. */
      heard: (id: string) =>
        guest.sent.findLast(
          ({ payload: { event, payload } }) => event === "tasks.changed" && payload.id === id,
        )?.payload.payload.status,
      context: () =>
        panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({ sender: guest }),
      async dispose() {
        await bridge.shutdownMedia();
        trust.__setTrustFileForTest(null);
        for (const [name, value] of Object.entries(previous))
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        panelAppElectronMock.userDataPath = previousUserDataPath;
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  test("a running tool outlives settings that cannot be read, and still ends when its panel is unbound", async () => {
    const f = await arrange();
    try {
      const first = await f.started("first");
      writeFileSync(f.settings, HALF);
      await oneRound();
      await expect(f.start("refused")).rejects.toThrow(/cannot read the settings/);
      // The page is told about a new turn, as it is every few seconds. Refusing that closes it.
      expect(await f.bind(true)).toBe(true);
      writeFileSync(first.files.finish, "");
      await until(() => f.heard(first.id) !== "running", "the task to be recorded");
      f.save({ panelAppBindings: ["fixture"] });
      expect(await f.task(first.id)).toMatchObject({
        status: "succeeded",
        result: { done: true },
      });

      const second = await f.started("second");
      f.save({ panelAppBindings: [] });
      await until(() => ended(second.files), "the second tool to be stopped");
      await expect(f.bind()).rejects.toThrow(/no longer bound/);
      f.save({ panelAppBindings: ["fixture"] });
      await until(async () => (await f.task(second.id)).status === "failed", "its record");
    } finally {
      await f.dispose();
    }
  }, 60_000);

  test("a trust registry that cannot be read stops nothing, and running work can be cancelled", async () => {
    const f = await arrange();
    try {
      const kept = await f.started("kept"),
        cancelled = await f.started("cancelled");
      renameSync(f.trustFile, `${f.trustFile}.away`);
      mkdirSync(f.trustFile); // A directory in the file's place cannot be read as one.
      await f.trust.warmTrustCache();
      await oneRound();
      await expect(f.start("refused")).rejects.toThrow(/cannot read which folders are trusted/);
      expect(await f.bind(true)).toBe(true);
      expect(await f.call("tasks.cancel", { id: cancelled.id })).toMatchObject({
        status: "cancelled",
      });
      rmdirSync(f.trustFile);
      renameSync(`${f.trustFile}.away`, f.trustFile);
      expect(await f.context()).toMatchObject({ trusted: true });
      expect((await f.task(kept.id)).status).toBe("running");
    } finally {
      await f.dispose();
    }
  }, 60_000);

  test("a refusal that can be read still counts while the other file cannot be", async () => {
    const f = await arrange();
    try {
      const first = await f.started("first");
      writeFileSync(f.settings, HALF);
      await f.trust.setTrust(f.project, "untrusted");
      await until(() => ended(first.files), "the tool to be stopped");
      f.save({ panelAppBindings: ["fixture"] });
      await f.trust.setTrust(f.project, "trusted");
      await until(async () => (await f.task(first.id)).status === "failed", "its record");

      const second = await f.started("second");
      writeFileSync(f.settings, HALF);
      writeFileSync(f.userSettings, JSON.stringify({ disabledPanelApps: ["fixture"] }));
      await until(() => ended(second.files), "the second tool to be stopped");
      writeFileSync(f.userSettings, "{}");
      f.save({ panelAppBindings: ["fixture"] });
      await until(async () => (await f.task(second.id)).status === "failed", "its record");
    } finally {
      await f.dispose();
    }
  }, 60_000);
}
