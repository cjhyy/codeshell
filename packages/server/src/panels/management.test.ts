import { panelExecutionGate, panelExecutionProject } from "./execution-gate.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installReviewedLocalPanelApp,
  listInstalledPanelApps,
  listProjectPanelApps,
  projectPanelAppPackagePins,
  resolvePanelAppBindingProjectPath,
  SettingsManager,
  previewLocalPanelApp,
  previewInstalledPanelAppUpdate,
  panelAppPackageDir,
  panelAppsRoot,
} from "@cjhyy/code-shell-core";
import { lock, setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { createPanelManagement } from "./management.js";
import { PanelBackgroundService } from "./background-services.js";

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(result.stderr || `git ${args[0]} failed (${result.signal ?? result.status})`);
  return result.stdout.trim();
}

describe("shared Web panel management with the real Core installer", () => {
  let root: string;
  let cwd: string;
  let repo: string;
  let restoreFixture: (() => void) | undefined;
  let commit: string;
  let fetches: string[];
  const owner = { ownerId: "owner-a", authorize: () => true };
  const input = { kind: "git", url: "https://github.com/codeshell-tests/panels", ref: "main" };
  const services: Array<ReturnType<typeof createPanelManagement>> = [];

  function writePanel(version = "1.0.0", permissions = ["storage"]) {
    mkdirSync(join(repo, ".codeshell-panel"), { recursive: true });
    mkdirSync(join(repo, "app"), { recursive: true });
    writeFileSync(
      join(repo, ".codeshell-panel/panel.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "test-panel",
        title: { default: "Test panel" },
        version,
        entry: "app/index.html",
        placement: "right-dock",
        icon: "panel",
        singleton: true,
        permissions,
      }),
    );
    writeFileSync(join(repo, "app/index.html"), `<!doctype html><body>Version ${version}</body>`);
    git(repo, "add", ".");
    git(repo, "commit", "-m", `version ${version}`);
    commit = git(repo, "rev-parse", "HEAD");
  }

  function localInput() {
    const path = join(root, "local-source");
    mkdirSync(path, { recursive: true });
    cpSync(join(repo, ".codeshell-panel"), join(path, ".codeshell-panel"), { recursive: true });
    cpSync(join(repo, "app"), join(path, "app"), { recursive: true });
    return { kind: "dir" as const, path };
  }

  function service(options: Partial<Parameters<typeof createPanelManagement>[0]> = {}) {
    const value = createPanelManagement({ cwd, resolveCommit: async () => commit, ...options });
    services.push(value);
    return value;
  }

  function initializeFixture() {
    cwd = join(root, "workspace %20");
    if (resolvePanelAppBindingProjectPath(cwd) !== cwd)
      throw new Error("Panel fixture would bind to an enclosing repository");

    // The installer uses HOME, while settings and test sessions honor explicit roots.
    const home = join(root, "home");
    const state = join(home, ".code-shell");
    mkdirSync(state, { recursive: true });
    process.env.HOME = home;
    process.env.CODE_SHELL_HOME = state;
    process.env.CODE_SHELL_TEST_HOME = state;
    repo = join(root, "repository");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "--initial-branch=main");
    git(repo, "config", "user.email", "panel-test@codeshell.local");
    git(repo, "config", "user.name", "Panel test");
    writePanel();
    fetches = [];
    globalThis.fetch = Object.assign(
      async (url: string | URL | Request) => {
        const target = new URL(String(url));
        expect(target.origin).toBe("https://codeload.github.com");
        const ref = decodeURIComponent(target.pathname.split("/zip/")[1]!);
        fetches.push(ref);
        const result = spawnSync(
          "git",
          ["archive", "--format=zip", "--prefix=panels-source/", ref],
          { cwd: repo, maxBuffer: 4 * 1024 * 1024 },
        );
        if (result.status !== 0) return new Response("missing ref", { status: 404 });
        return new Response(result.stdout, {
          headers: {
            "content-type": "application/zip",
            "content-length": String(result.stdout.length),
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ) as typeof fetch;
  }

  function cleanupFixture() {
    const restore = restoreFixture;
    restoreFixture = undefined;
    try {
      for (const instance of services.splice(0)) instance.close();
    } finally {
      restore?.();
    }
  }

  beforeEach(() => {
    const previousFetch = globalThis.fetch;
    const previous = {
      HOME: process.env.HOME,
      CODE_SHELL_HOME: process.env.CODE_SHELL_HOME,
      CODE_SHELL_TEST_HOME: process.env.CODE_SHELL_TEST_HOME,
    };
    root = mkdtempSync(join(realpathSync(tmpdir()), "cs-web-panel-management-"));
    restoreFixture = () => {
      globalThis.fetch = previousFetch;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    };
    try {
      initializeFixture();
    } catch (error) {
      cleanupFixture();
      throw error;
    }
  });

  afterEach(cleanupFixture);

  test("snapshot reads origins during a registry write without blocking the installer", async () => {
    const api = service();
    const dir = panelAppsRoot();
    mkdirSync(dir, { recursive: true });
    const release = await lock(dir);
    const wait = Atomics.wait;
    try {
      Atomics.wait = () => {
        throw Error("synchronous wait while the async writer needs the event loop");
      };
      expect((await api.snapshot()).panels).toEqual([]);
    } finally {
      Atomics.wait = wait;
      await release();
    }
  });

  test.each([true, false])(
    "runtime revisions follow live binding, disable and compatibility (project packages %s)",
    async (projectPackages) => {
      let supported = true;
      const api = service({ projectPackages, compatibility: () => ({ supported, reasons: [] }) });
      await api.install(owner, (await api.preview(owner, input)).reviewToken);
      const installed = (await api.snapshot()).panels[0]!;
      const runtime = () => api.runtimePanel(installed.id);
      for (let read = 0; read < 3; read++)
        expect(await runtime()).toMatchObject({
          enabled: true,
          revision: installed.revision,
          app: { id: installed.id, permissions: installed.permissions },
        });
      supported = false;
      expect((await runtime())?.enabled).toBe(false);
      supported = true;
      const peer = service({ projectPackages });
      const unbound = (await peer.binding(owner, installed.id, false, installed.revision))
        .panels[0]!;
      expect(await runtime()).toMatchObject({ enabled: false, revision: unbound.revision });
      await peer.binding(owner, installed.id, true, unbound.revision);
      const settings = new SettingsManager(cwd, "full");
      settings.mutateSettingsForScope("user", cwd, (raw) => {
        raw.disabledPanelApps = [installed.id];
      });
      const userSettings = join(root, "home", ".code-shell", "settings.json");
      expect(JSON.parse(readFileSync(userSettings, "utf8")).disabledPanelApps).toEqual([
        installed.id,
      ]);
      const disabled = (await peer.snapshot(installed.id)).panels[0]!;
      expect(await runtime()).toMatchObject({ enabled: false, revision: disabled.revision });
      settings.mutateSettingsForScope("user", cwd, (raw) => {
        delete raw.disabledPanelApps;
      });
      expect(await runtime()).toMatchObject({ enabled: true, revision: installed.revision });
      await peer.remove(owner, installed.id, installed.revision);
      expect(await runtime()).toBeUndefined();
    },
  );

  test("installs the reviewed commit after HEAD moves and keeps Desktop updates on the original branch", async () => {
    const api = service();
    const reviewedCommit = commit;
    const discovery = await api.discover(owner, input);
    expect(discovery.source.commit).toBe(reviewedCommit);
    expect(discovery.panels[0]?.source.ref).toBe("main");
    const reviewed = await api.preview(owner, input);
    expect(reviewed.reviewToken).not.toMatch(/^[a-f0-9]{64}$/);
    writePanel("2.0.0");
    await api.install(owner, reviewed.reviewToken);
    const installed = (await api.snapshot()).panels[0]!;
    expect(installed).toMatchObject({
      version: "1.0.0",
      bound: true,
      enabled: true,
      source: { ref: "main", commit: reviewedCommit },
    });
    expect(
      readFileSync(
        join(process.env.HOME!, ".code-shell/panel-apps/test-panel/app/index.html"),
        "utf8",
      ),
    ).toContain("Version 1.0.0");
    expect(fetches.every((ref) => ref === reviewedCommit)).toBe(true);
    expect((await listInstalledPanelApps())[0]?.source).toMatchObject({ ref: "main" });
    expect((await previewInstalledPanelAppUpdate("test-panel")).version).toBe("2.0.0");
    const update = await api.previewUpdate(owner, installed.id, installed.revision);
    expect(update.source.commit).toBe(commit);
    await api.install(owner, update.reviewToken);
    expect((await api.snapshot()).panels[0]?.version).toBe("2.0.0");
  });

  function useAdvertisedRefs() {
    const archiveFetch = globalThis.fetch;
    let refLookups = 0;
    globalThis.fetch = Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const target = new URL(String(url));
        if (target.origin === "https://github.com") {
          expect(target.pathname).toBe("/codeshell-tests/panels.git/info/refs");
          expect(target.search).toBe("?service=git-upload-pack");
          expect(init?.redirect).toBe("error");
          refLookups++;
          const packet = (value: string) =>
            (Buffer.byteLength(value) + 4).toString(16).padStart(4, "0") + value;
          return new Response(
            packet("# service=git-upload-pack\n") +
              "0000" +
              packet(`${commit} HEAD\0symref=HEAD:refs/heads/main\n`) +
              packet(`${commit} refs/heads/main\n`) +
              "0000",
            { headers: { "content-type": "application/x-git-upload-pack-advertisement" } },
          );
        }
        // The archive fixture rejects every origin other than codeload, including api.github.com.
        return archiveFetch(url, init);
      },
      { preconnect: archiveFetch.preconnect },
    ) as typeof fetch;
    return () => refLookups;
  }

  test("the default resolver previews and installs immutable updates without the rate-limited GitHub API", async () => {
    const refLookups = useAdvertisedRefs();
    const api = service({ resolveCommit: undefined });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const current = (await api.snapshot()).panels[0]!;
    writePanel("2.0.0");
    const reviewedCommit = commit;
    const review = await api.previewUpdate(owner, current.id, current.revision);
    expect(review.source.commit).toBe(reviewedCommit);
    writePanel("3.0.0");
    await api.install(owner, review.reviewToken);
    expect((await api.snapshot()).panels[0]?.version).toBe("2.0.0");
    expect((await listInstalledPanelApps())[0]?.source).toMatchObject({ ref: "main" });
    expect(refLookups()).toBe(2);
    // Update preparation revalidates the pinned source before draining services.
    expect(fetches).toEqual([current.source!.commit, reviewedCommit, reviewedCommit]);
  });

  test("Desktop project updates use the default ref resolver and retain the reviewed SHA when HEAD moves", async () => {
    const refLookups = useAdvertisedRefs();
    const api = service({
      projectPackages: true,
      allowLocalSources: true,
      resolveCommit: undefined,
    });
    const originalCommit = commit;
    const initial = await api.previewProjectSource(owner, input);
    await api.install(owner, initial.reviewToken);
    const current = (await api.snapshot()).panels[0]!;
    writePanel("2.0.0");
    const reviewedCommit = commit;
    const review = await api.previewProjectUpdate(owner, current.id, current.revision);
    expect(review.preview.version).toBe("2.0.0");
    expect(review.installedVersion).toBe("1.0.0");
    expect(review.installedPermissions).toEqual(["storage"]);
    writePanel("3.0.0");
    await api.install(owner, review.reviewToken, true, {
      overwrite: true,
      expectedId: current.id,
    });
    const selected = (await listProjectPanelApps(cwd))[0]!;
    expect(selected.version).toBe("2.0.0");
    expect(selected.source).toMatchObject({ ref: "main" });
    expect(readFileSync(join(selected.installPath, "app/index.html"), "utf8")).toContain(
      "Version 2.0.0",
    );
    expect((await listInstalledPanelApps())[0]?.source).toMatchObject({ ref: "main" });
    expect(projectPanelAppPackagePins(cwd)[current.id]).toMatchObject({
      version: "2.0.0",
      packageDigest: selected.packageDigest!,
    });
    expect(refLookups()).toBe(2);
    expect(fetches).toEqual([originalCommit, reviewedCommit, reviewedCommit]);
  });

  test("reviews compare permissions with the project's selected package rather than the newer catalog", async () => {
    const first = service({ projectPackages: true, allowLocalSources: true });
    await first.install(owner, (await first.previewProjectSource(owner, input)).reviewToken);
    const elsewhere = join(root, "other-project");
    mkdirSync(elsewhere);
    const second = service({ cwd: elsewhere, projectPackages: true, allowLocalSources: true });
    const available = (await second.snapshot()).panels[0]!;
    await second.binding(owner, available.id, true, available.revision);
    const original = (await second.snapshot()).panels[0]!;

    writePanel("2.0.0", ["context.workspace"]);
    const current = (await first.snapshot()).panels[0]!;
    const update = await first.previewUpdate(owner, current.id, current.revision);
    await first.install(owner, update.reviewToken);
    expect((await listInstalledPanelApps())[0]?.permissions).toEqual(["context.workspace"]);
    // The update moved this project too; it keeps 1.0.0 only by rolling back afterwards.
    const moved = (await second.snapshot()).panels[0]!;
    expect(moved.version).toBe("2.0.0");
    const rollback = await second.previewRestore(
      owner,
      moved.id,
      original.packageDigest,
      moved.revision,
    );
    await second.restore(owner, rollback.reviewToken);
    const selected = (await second.snapshot()).panels[0]!;
    expect(selected.version).toBe("1.0.0");

    writePanel("3.0.0", ["storage", "context.workspace"]);
    for (const review of [
      await second.previewUpdate(owner, selected.id, selected.revision),
      await second.previewProjectUpdate(owner, selected.id, selected.revision),
      await second.previewProjectSource(owner, localInput()),
    ]) {
      expect(review.installedVersion).toBe("1.0.0");
      expect(review.installedPermissions).toEqual(["storage"]);
      expect(review.preview.permissions).toEqual(["storage", "context.workspace"]);
    }
  });

  test("reviews distinguish a known empty permission baseline from a new installation", async () => {
    writePanel("1.1.0", []);
    const api = service({ projectPackages: true, allowLocalSources: true });
    const initial = await api.preview(owner, input);
    const nativeInitial = await api.previewProjectSource(owner, localInput());
    for (const review of [initial, nativeInitial]) {
      expect(review).not.toHaveProperty("installedVersion");
      expect(review).not.toHaveProperty("installedPermissions");
    }
    await api.install(owner, initial.reviewToken);
    const current = (await api.snapshot()).panels[0]!;
    writePanel("2.0.0");
    for (const review of [
      await api.previewUpdate(owner, current.id, current.revision),
      await api.previewProjectUpdate(owner, current.id, current.revision),
    ]) {
      expect(review.installedVersion).toBe("1.1.0");
      expect(review).toHaveProperty("installedPermissions", []);
      expect(review.preview.permissions).toEqual(["storage"]);
    }
  });

  test("rebinding the package a current pin selects leaves settings and a pending review intact", async () => {
    const api = service({ projectPackages: true });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const bound = (await api.snapshot()).panels[0]!;
    const storedPins = () =>
      new SettingsManager(cwd, "full").getRawForScope("project", cwd, { strict: true })
        .panelAppPins;
    const before = storedPins();
    writePanel("2.0.0");
    const review = await api.previewUpdate(owner, bound.id, bound.revision);
    await api.binding(owner, bound.id, true, bound.revision);
    expect(storedPins()).toEqual(before);
    expect((await api.snapshot()).panels[0]?.revision).toBe(bound.revision);
    await api.install(owner, review.reviewToken);
    expect((await api.snapshot()).panels[0]?.version).toBe("2.0.0");
  });

  test("scoped management snapshots keep current authorization and do not return another app", async () => {
    const api = service({ projectPackages: true });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const full = await api.snapshot();
    expect(await api.snapshot("test-panel")).toEqual(full);
    expect((await api.snapshot("absent-panel")).panels).toEqual([]);
    const current = full.panels[0]!;
    await api.binding(owner, current.id, false, current.revision);
    expect((await api.snapshot(current.id)).panels[0]?.enabled).toBe(false);
    await expect(api.snapshot("../test-panel")).rejects.toThrow();
  });

  test("another project's update moves every bound project and stales its old revision", async () => {
    const first = service({ projectPackages: true });
    const elsewhere = join(root, "other-project");
    mkdirSync(elsewhere);
    const second = service({ cwd: elsewhere, projectPackages: true });
    await first.install(owner, (await first.preview(owner, input)).reviewToken);
    const available = (await second.snapshot()).panels[0]!;
    await second.binding(owner, available.id, true, available.revision);
    const old = (await second.snapshot()).panels[0]!;
    const selected = (await listProjectPanelApps(elsewhere))[0]!;
    expect(selected.installPath).toContain("/.versions/test-panel/");
    expect(projectPanelAppPackagePins(elsewhere)[old.id]).toMatchObject({
      version: "1.0.0",
      packageDigest: old.packageDigest!,
    });
    writePanel("2.0.0");
    const firstOld = (await first.snapshot()).panels[0]!;
    const update = await first.previewUpdate(owner, firstOld.id, firstOld.revision);
    await first.install(owner, update.reviewToken);
    expect((await first.snapshot()).panels[0]?.version).toBe("2.0.0");
    const moved = (await second.snapshot()).panels[0]!;
    expect(moved).toMatchObject({ version: "2.0.0", enabled: true });
    expect(moved.revision).not.toBe(old.revision);
    expect(projectPanelAppPackagePins(elsewhere)[old.id]).toBeUndefined();
    // A device still holding the pre-update revision must refresh first.
    await expect(second.binding(owner, old.id, false, old.revision)).rejects.toMatchObject({
      status: 409,
    });
    await second.binding(owner, moved.id, false, moved.revision);
    const latest = (await second.snapshot()).panels[0]!;
    expect(latest.version).toBe("2.0.0");
    await second.binding(owner, latest.id, true, latest.revision);
    expect((await second.snapshot()).panels[0]).toMatchObject({ version: "2.0.0", bound: true });
  });

  test("reviewed updates block affected work in every bound project and close admission during commit", async () => {
    let checkWrite: (() => Promise<void>) | undefined;
    const api = service({
      projectPackages: true,
      withMutation: async (write) => {
        await checkWrite?.();
        return write();
      },
    });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const old = (await api.snapshot()).panels[0]!;
    const elsewhere = join(root, "pinned-project");
    mkdirSync(elsewhere);
    const other = service({ cwd: elsewhere, projectPackages: true });
    const available = (await other.snapshot()).panels[0]!;
    await other.binding(owner, available.id, true, available.revision);
    writePanel("2.0.0");
    const review = await api.previewUpdate(owner, old.id, old.revision);
    for (const projectPath of [cwd, join(root, "legacy"), elsewhere]) {
      // A catalog update reaches every project, pinned or not.
      const release = panelExecutionGate.enter({ appId: old.id, projectPath });
      try {
        await expect(api.install(owner, review.reviewToken)).rejects.toMatchObject({
          status: 409,
        });
        expect((await api.snapshot()).panels[0]!.version).toBe("1.0.0");
      } finally {
        release();
      }
    }
    checkWrite = async () => {
      for (const projectPath of [cwd, elsewhere])
        expect(() => panelExecutionGate.enter({ appId: old.id, projectPath })).toThrow("正在更新");
    };
    await api.install(owner, review.reviewToken);
    expect((await api.snapshot()).panels[0]!.version).toBe("2.0.0");
    expect((await other.snapshot()).panels[0]!.version).toBe("2.0.0");
    checkWrite = undefined;
    const updated = (await api.snapshot()).panels[0]!;
    const releaseOther = panelExecutionGate.enter({ appId: old.id, projectPath: elsewhere });
    try {
      await expect(api.remove(owner, old.id, updated.revision)).rejects.toMatchObject({
        status: 409,
      });
    } finally {
      releaseOther();
    }
  });

  test("a stale project update review is rejected after another project's update moved it", async () => {
    const first = service({ projectPackages: true });
    const second = service({ cwd: join(root, "other-project"), projectPackages: true });
    mkdirSync(join(root, "other-project"));
    await first.install(owner, (await first.preview(owner, input)).reviewToken);
    const available = (await second.snapshot()).panels[0]!;
    await second.binding(owner, available.id, true, available.revision);
    const one = (await first.snapshot()).panels[0]!;
    const two = (await second.snapshot()).panels[0]!;
    writePanel("2.0.0");
    const stale = await second.previewUpdate(owner, two.id, two.revision);
    await first.install(
      owner,
      (await first.previewUpdate(owner, one.id, one.revision)).reviewToken,
    );
    await expect(second.install(owner, stale.reviewToken)).rejects.toMatchObject({ status: 409 });
    // The catalog update already moved this project to the installed bytes.
    const moved = (await second.snapshot()).panels[0]!;
    expect(moved.version).toBe("2.0.0");
    expect(moved.revision).not.toBe(two.revision);
  });

  test("post-install binding CAS preserves a concurrent device's unbind and old package pin", async () => {
    const api = service({ projectPackages: true });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const old = (await api.snapshot()).panels[0]!;
    const rawPins = () =>
      new SettingsManager(cwd, "full").getRawForScope("project", cwd, { strict: true })
        .panelAppPins;
    const oldPins = rawPins();
    writePanel("2.0.0");
    const update = await api.previewUpdate(owner, old.id, old.revision);
    let changed = false;
    const otherDevice = {
      ownerId: owner.ownerId,
      authorize() {
        const page = join(process.env.HOME!, ".code-shell/panel-apps/test-panel/app/index.html");
        if (!changed && readFileSync(page, "utf8").includes("2.0.0")) {
          changed = true;
          new SettingsManager(cwd, "full").mutateSettingsForScope("project", cwd, (settings) => {
            settings.panelAppBindings = [];
          });
        }
        return true;
      },
    };
    await expect(api.install(otherDevice, update.reviewToken)).rejects.toMatchObject({
      status: 409,
    });
    expect(changed).toBe(true);
    // The failed binding write leaves the stored pin alone; the catalog still moved.
    expect(rawPins()).toEqual(oldPins);
    expect((await api.snapshot()).panels[0]).toMatchObject({ version: "2.0.0", bound: false });
  });

  test("missing pinned package and invalid project settings never fall through to the catalog", async () => {
    const api = service({ projectPackages: true, allowLocalSources: true });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const selected = (await listProjectPanelApps(cwd))[0]!;
    rmSync(selected.installPath, { recursive: true });
    const broken = await api.snapshot();
    expect(broken.panels).toEqual([]);
    expect(broken.issues).toMatchObject([
      { id: selected.id, version: "1.0.0", code: "package_unavailable" },
    ]);
    expect((await listInstalledPanelApps())[0]?.version).toBe("1.0.0");
    const review = await api.previewProjectSource(owner, localInput());
    expect(review.preview.alreadyInstalled).toBe(true);
    expect(review).not.toHaveProperty("installedVersion");
    expect(review).not.toHaveProperty("installedPermissions");
    writeFileSync(join(cwd, ".code-shell/settings.json"), '{"panelAppPins":null}');
    await expect(api.snapshot()).rejects.toThrow();
  });

  async function restorationFixture(
    options: Partial<Parameters<typeof createPanelManagement>[0]> = {},
  ) {
    const api = service({ projectPackages: true, ...options });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const old = (await api.snapshot()).panels[0]!;
    writePanel("2.0.0", []);
    await api.install(owner, (await api.previewUpdate(owner, old.id, old.revision)).reviewToken);
    const current = (await api.snapshot()).panels[0]!;
    return { api, old, current };
  }

  test("reviewed restoration changes only the project pin, preserves data and checks additional permissions", async () => {
    const { api, old, current } = await restorationFixture();
    const peerCwd = join(root, "second-project");
    mkdirSync(peerCwd);
    const peer = service({ cwd: peerCwd, projectPackages: true });
    const peerPanel = (await peer.snapshot()).panels[0]!;
    await peer.binding(owner, peerPanel.id, true, peerPanel.revision);
    writeFileSync(join(cwd, "project-data.json"), '{"documentVersion":2}');
    const history = await api.packageHistory(owner, old.id, current.revision);
    expect(history.current.version).toBe("2.0.0");
    expect(history.versions.map((app) => app.version).sort()).toEqual(["1.0.0", "2.0.0"]);
    expect(await api.runtimePanel(old.id)).toMatchObject({
      revision: current.revision,
      app: { version: "2.0.0" },
    });
    const preview = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    expect(preview.addedPermissions).toEqual(["storage"]);
    expect(preview.current.version).toBe("2.0.0");
    preview.version = "forged"; // Caller cannot change a held review.
    await api.restore(owner, preview.reviewToken);
    expect((await api.snapshot()).panels[0]).toMatchObject({
      version: "1.0.0",
      revision: old.revision,
    });
    expect((await peer.snapshot()).panels[0]?.version).toBe("2.0.0");
    expect((await listInstalledPanelApps())[0]?.version).toBe("2.0.0");
    expect(readFileSync(join(cwd, "project-data.json"), "utf8")).toBe('{"documentVersion":2}');
    await expect(api.restore(owner, preview.reviewToken)).rejects.toMatchObject({ status: 409 });
    const final = (await api.snapshot(old.id)).panels[0]!;
    expect(await api.runtimePanel(old.id)).toMatchObject({
      revision: final.revision,
      app: { version: final.version, packageDigest: final.packageDigest },
    });
  });

  test("a saved change is not reported as failed when its listener fails", async () => {
    const changes: string[] = [];
    const { api, old, current } = await restorationFixture({
      onChanged: (_id, kind) => {
        changes.push(kind);
        throw new Error("listener fixture failed");
      },
    });
    expect(current.version).toBe("2.0.0");
    const preview = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    await api.restore(owner, preview.reviewToken);
    const restored = (await api.snapshot()).panels[0]!;
    expect(restored.version).toBe("1.0.0");
    const unbound = (await api.binding(owner, old.id, false, restored.revision)).panels[0]!;
    expect(unbound.bound).toBe(false);
    expect(await api.remove(owner, old.id, unbound.revision)).toEqual({ removed: true });
    expect(changes).toEqual(["install", "update", "binding", "binding", "remove"]);
  });

  test("missing selected bytes can be explicitly repaired without changing project data", async () => {
    const { api, old, current } = await restorationFixture();
    const config = join(cwd, ".code-shell/settings.json");
    const original = readFileSync(config, "utf8");
    rmSync(panelAppPackageDir(current.id, current.packageDigest!), { recursive: true });
    const broken = await api.snapshot();
    expect(broken.panels).toEqual([]);
    expect(broken.issues).toMatchObject([{ id: current.id, version: "2.0.0", bound: true }]);
    expect(readFileSync(config, "utf8")).toBe(original);
    const issue = broken.issues![0]!;
    const history = await api.packageHistory(owner, issue.id, issue.revision);
    expect(history.current).toMatchObject({ version: "2.0.0", unavailable: true });
    expect(history.versions.map((app) => app.version)).toEqual(["1.0.0"]);
    const preview = await api.previewRestore(owner, issue.id, old.packageDigest, issue.revision);
    expect(preview.addedPermissions).toEqual(preview.permissions);
    writeFileSync(join(cwd, "project-data.json"), '{"documentVersion":2}');
    await api.restore(owner, preview.reviewToken);
    expect((await api.snapshot()).issues).toBeUndefined();
    expect((await api.snapshot()).panels[0]?.version).toBe("1.0.0");
    expect(readFileSync(join(cwd, "project-data.json"), "utf8")).toBe('{"documentVersion":2}');
  });

  test("repair reviews reject concurrent project edits and corrupt configuration", async () => {
    const { api, old, current } = await restorationFixture();
    writeFileSync(
      join(panelAppPackageDir(current.id, current.packageDigest!), "app/index.html"),
      "damaged",
    );
    const issue = (await api.snapshot()).issues![0]!;
    const preview = await api.previewRestore(owner, issue.id, old.packageDigest, issue.revision);
    new SettingsManager(cwd, "full").mutateSettingsForScope("project", cwd, (settings) => {
      settings.panelAppBindings = [];
    });
    await expect(api.restore(owner, preview.reviewToken)).rejects.toMatchObject({ status: 409 });
    writeFileSync(join(cwd, ".code-shell/settings.json"), '{"panelAppPins":null}');
    await expect(api.restore(owner, preview.reviewToken)).rejects.toThrow();
  });

  test("restore reviews enforce owner, expiration, revocation and concurrent project edits", async () => {
    let now = Date.now();
    const { api, old, current } = await restorationFixture({ now: () => now });
    const preview = () => api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const first = await preview();
    await expect(
      api.restore({ ...owner, ownerId: "other" }, first.reviewToken),
    ).rejects.toMatchObject({ status: 403 });
    now += 9 * 60_000;
    await expect(api.restore(owner, first.reviewToken)).rejects.toMatchObject({ status: 409 });
    const expiredOnLogout = await preview();
    api.cancelOwner(owner.ownerId);
    await expect(api.restore(owner, expiredOnLogout.reviewToken)).rejects.toMatchObject({
      status: 409,
    });
    const stale = await preview();
    await api.binding(owner, current.id, false, current.revision);
    await expect(api.restore(owner, stale.reviewToken)).rejects.toMatchObject({ status: 409 });
    expect((await api.snapshot()).panels[0]?.bound).toBe(false);
  });

  test("cancelled restore reviews release capacity without changing pins or other owner reviews", async () => {
    const { api, old, current } = await restorationFixture();
    const preview = () => api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const reviews = [];
    for (let i = 0; i < 8; i++) reviews.push(await preview());
    await expect(preview()).rejects.toMatchObject({ status: 429 });
    const token = reviews[0]!.reviewToken;
    await expect(api.cancelRestore({ ...owner, ownerId: "other" }, token)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      api.cancelRestore({ ...owner, authorize: async () => false }, token),
    ).rejects.toMatchObject({ status: 401 });
    await expect(preview()).rejects.toMatchObject({ status: 429 });
    await api.cancelRestore(owner, token);
    await api.cancelRestore(owner, token);
    await expect(api.restore(owner, token)).rejects.toMatchObject({ status: 409 });
    for (let i = 0; i < 12; i++) {
      const review = await preview();
      await api.cancelRestore(owner, review.reviewToken);
    }
    expect((await api.snapshot()).panels[0]?.packageDigest).toBe(current.packageDigest);
    await api.restore(owner, reviews[1]!.reviewToken);
    expect((await api.snapshot()).panels[0]?.packageDigest).toBe(old.packageDigest);
  });

  test("restore refuses live execution and rechecks target bytes after review", async () => {
    const { api, old, current } = await restorationFixture();
    const preview = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const release = panelExecutionGate.enter({ appId: old.id, projectPath: cwd });
    try {
      await expect(api.restore(owner, preview.reviewToken)).rejects.toThrow("任务");
    } finally {
      release();
    }
    writeFileSync(
      join(panelAppPackageDir(old.id, old.packageDigest!), "app/index.html"),
      "changed after review",
    );
    await expect(api.restore(owner, preview.reviewToken)).rejects.toThrow("content has changed");
    expect((await api.snapshot()).panels[0]?.version).toBe("2.0.0");
    const inventory = await api.packageHistory(owner, old.id, current.revision);
    expect(inventory.unavailablePackages).toBe(1);
    expect(inventory.versions.map((app) => app.version)).toEqual(["2.0.0"]);
  });

  test("reviewed restore drains only its service scope behind admission and rechecks before committing", async () => {
    const { api, old, current } = await restorationFixture();
    const review = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const scope = { appId: old.id, projectPath: cwd, holder: { kind: "service" as const } };
    const peer = { ...scope, projectPath: join(root, "other-project") };
    const release = panelExecutionGate.enter(scope);
    const releasePeer = panelExecutionGate.enter(peer);
    let entered!: () => void;
    const draining = new Promise<void>((resolve) => (entered = resolve));
    let finish!: () => void;
    const exited = new Promise<void>((resolve) => (finish = resolve));
    const unregister = panelExecutionGate.registerServiceDrain(async (matches) => {
      expect(matches(scope)).toBe(true);
      expect(matches(peer)).toBe(false);
      expect(() => panelExecutionGate.enter(scope)).toThrow("正在更新");
      entered();
      await exited;
      release();
    });
    const restoring = api.restore(owner, review.reviewToken);
    try {
      await draining;
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(current.packageDigest);
      expect(
        panelExecutionGate.blockers((value) => value.projectPath === panelExecutionProject(cwd)),
      ).toHaveLength(1);
      finish();
      expect(await restoring).toEqual({ id: old.id, packageDigest: old.packageDigest });
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(old.packageDigest);
      expect(
        panelExecutionGate.blockers((value) => value.projectPath === peer.projectPath),
      ).toHaveLength(1);
    } finally {
      finish();
      await restoring.catch(() => undefined);
      release();
      releasePeer();
      unregister();
    }
  });

  test("real coordinator restore waits for custody exit and refuses unconfirmed replacement", async () => {
    const { api, old, current } = await restorationFixture();
    const scope = { appId: old.id, projectPath: cwd, name: "feed" };
    let announce!: () => void, confirm!: (dead: boolean) => void;
    const stopping = new Promise<void>((resolve) => {
      announce = resolve;
    });
    let exitProof = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const workers: Array<{ alive: boolean; pid: number }> = [];
    const identity = (pid: number) => ({
      pid,
      host: "owned-fixture",
      boot: "fixture-boot",
      start: String(pid),
      machine: "fixture-machine",
    });
    const coordinator = new PanelBackgroundService({
      rootDir: join(root, "services"),
      gate: panelExecutionGate,
      identities: { current: identity, status: () => "alive" },
      groupStatus: (value) =>
        workers.find((worker) => worker.pid === value.pid)?.alive ? "unknown" : "dead",
      describe: async () => ({
        revision: (await api.snapshot()).panels[0]!.revision,
        entry: "feed",
        packageRoot: root,
        cwd,
        executable: "/unused-owned-runtime",
        sha256: "a".repeat(64),
        definition: {
          entry: "feed",
          channels: { quotes: { maxBytes: 1024 } },
          maxLifetimeMs: 21_600_000,
          idleGraceMs: 0,
        },
      }),
      spawn: async (input) => {
        const worker = { alive: true, pid: 90_000_000 + workers.length };
        workers.push(worker);
        let exited!: () => void;
        return {
          identity: identity(worker.pid),
          prepare: async () => identity(worker.pid),
          activate: () => input.onLine({ t: "ready" }),
          send() {},
          exited: new Promise<void>((resolve) => {
            exited = resolve;
          }),
          terminate: async () => {
            announce();
            const dead = await exitProof;
            if (dead) {
              worker.alive = false;
              exited();
            }
            return dead;
          },
        };
      },
    });
    let pending: Promise<unknown> | undefined;
    try {
      await coordinator.initialize();
      await coordinator.setDesired(scope, {
        desired: "always",
        expectedRevision: 0,
        requestKey: "start",
      });
      const review = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
      pending = api.restore(owner, review.reviewToken);
      await stopping;
      expect(workers).toHaveLength(1);
      expect(workers[0]!.alive).toBe(true);
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(current.packageDigest);
      confirm(true);
      await pending;
      await coordinator.tick();
      expect(workers[0]!.alive).toBe(false);
      expect(workers).toHaveLength(2);
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(old.packageDigest);
      exitProof = Promise.resolve(false);
      const selected = (await api.snapshot()).panels[0]!;
      const second = await api.previewRestore(
        owner,
        old.id,
        current.packageDigest,
        selected.revision,
      );
      await expect(api.restore(owner, second.reviewToken)).rejects.toMatchObject({
        blockers: [{ holder: { kind: "service" } }],
      });
      expect((await coordinator.get(scope)).phase).toBe("stop-unconfirmed");
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(old.packageDigest);
      expect(workers).toHaveLength(2);
      expect(workers[1]!.alive).toBe(true);
    } finally {
      confirm(true);
      await pending?.catch(() => undefined);
      exitProof = Promise.resolve(true);
      await coordinator.shutdown();
    }
  });

  test("restore preserves stop-unconfirmed custody and review until an explicit retry after exit", async () => {
    const { api, old, current } = await restorationFixture();
    const review = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const scope = {
      appId: old.id,
      projectPath: cwd,
      holder: { kind: "service" as const, label: "feed: stop-unconfirmed" },
    };
    const release = panelExecutionGate.enter(scope);
    let drains = 0;
    const unregister = panelExecutionGate.registerServiceDrain(async () => {
      drains++;
    });
    try {
      await expect(api.restore(owner, review.reviewToken)).rejects.toMatchObject({
        blockers: [{ ...scope, projectPath: panelExecutionProject(cwd), count: 1 }],
      });
      expect(drains).toBe(1);
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(current.packageDigest);
      expect(panelExecutionGate.blockers(() => true)).toHaveLength(1);
      release();
      await api.restore(owner, review.reviewToken);
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(old.packageDigest);
    } finally {
      release();
      unregister();
    }
  });

  test("restore validates stale authority and corrupt target bytes before draining service custody", async () => {
    const { api, old, current } = await restorationFixture();
    const review = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const release = panelExecutionGate.enter({
      appId: old.id,
      projectPath: cwd,
      holder: { kind: "service" },
    });
    let drains = 0;
    const unregister = panelExecutionGate.registerServiceDrain(async () => {
      drains++;
    });
    try {
      await expect(
        api.restore({ ...owner, ownerId: "other" }, review.reviewToken),
      ).rejects.toMatchObject({ status: 403 });
      writeFileSync(
        join(panelAppPackageDir(old.id, old.packageDigest!), "app/index.html"),
        "tampered",
      );
      await expect(api.restore(owner, review.reviewToken)).rejects.toThrow("content has changed");
      expect(drains).toBe(0);
      expect(panelExecutionGate.blockers(() => true)).toHaveLength(1);
    } finally {
      release();
      unregister();
    }
  });

  for (const boundary of ["prepare", "write"] as const) {
    test(`restore cancels at the ${boundary} validation continuation without crossing its lease`, async () => {
      let armed = false,
        cancelOnNextClock = false,
        cancelled = false;
      let phase: "prepare" | "write" = "prepare";
      const fixture = await restorationFixture({
        compatibility: (app) => {
          // The selected package is v2. Validation of the reviewed v1 target
          // arms cancellation at its final lease clock read, before returning
          // through the async validator's continuation. No elapsed-time race.
          if (armed && app.version === "1.0.0" && phase === boundary) cancelOnNextClock = true;
          return { supported: true, reasons: [] };
        },
        now: () => {
          if (cancelOnNextClock) {
            cancelOnNextClock = false;
            queueMicrotask(() => {
              cancelled = true;
              api.cancelOwner(owner.ownerId);
            });
          }
          return 1000;
        },
      });
      const api = fixture.api;
      const { old, current } = fixture;
      const review = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
      let drains = 0;
      const unregister = panelExecutionGate.registerServiceDrain(async () => {
        drains++;
        phase = "write";
      });
      armed = true;
      try {
        await expect(api.restore(owner, review.reviewToken)).rejects.toMatchObject({ status: 401 });
        expect(cancelled).toBe(true);
        expect(drains).toBe(boundary === "prepare" ? 0 : 1);
        expect((await api.snapshot()).panels[0]!.packageDigest).toBe(current.packageDigest);
      } finally {
        unregister();
      }
    });
  }

  test("restore rechecks owner revocation after service drain before writing the project pin", async () => {
    const { api, old, current } = await restorationFixture();
    const review = await api.previewRestore(owner, old.id, old.packageDigest, current.revision);
    const release = panelExecutionGate.enter({
      appId: old.id,
      projectPath: cwd,
      holder: { kind: "service" },
    });
    const unregister = panelExecutionGate.registerServiceDrain(async () => {
      release();
      api.cancelOwner(owner.ownerId);
    });
    try {
      await expect(api.restore(owner, review.reviewToken)).rejects.toThrow();
      expect((await api.snapshot()).panels[0]!.packageDigest).toBe(current.packageDigest);
    } finally {
      release();
      unregister();
    }
  });

  test("owner-bound reviews expire on logout and pending network work cannot issue another review", async () => {
    const api = service();
    const reviewed = await api.preview(owner, input);
    await expect(
      api.install({ ownerId: "owner-b", authorize: () => true }, reviewed.reviewToken),
    ).rejects.toMatchObject({ status: 403 });
    api.cancelOwner(owner.ownerId);
    await expect(api.install(owner, reviewed.reviewToken)).rejects.toMatchObject({ status: 409 });
    let release!: (value: string) => void;
    const delayed = service({
      resolveCommit: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const pending = delayed.preview(owner, input);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
    delayed.cancelOwner(owner.ownerId);
    release(commit);
    await expect(pending).rejects.toMatchObject({ status: 401 });
    expect(await listInstalledPanelApps()).toEqual([]);
  });

  test("rechecks authorization after Core staging and removes uncommitted files", async () => {
    const api = service();
    const reviewed = await api.preview(owner, input);
    const appRoot = join(process.env.HOME!, ".code-shell/panel-apps");
    const revokingOwner = {
      ownerId: owner.ownerId,
      authorize: () =>
        !existsSync(appRoot) ||
        !readdirSync(appRoot).some((name) => name.startsWith(".tmp-test-panel-")),
    };
    await expect(api.install(revokingOwner, reviewed.reviewToken)).rejects.toMatchObject({
      status: 401,
    });
    expect(await listInstalledPanelApps()).toEqual([]);
    expect(readdirSync(appRoot).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
    expect(existsSync(join(cwd, ".code-shell/settings.json"))).toBe(false);
  });

  test("binding CAS spans workspace services and never changes another workspace", async () => {
    const first = service();
    const second = service();
    const elsewhere = join(root, "other-workspace");
    mkdirSync(elsewhere);
    const other = service({ cwd: elsewhere });
    await first.install(owner, (await first.preview(owner, input)).reviewToken);
    const old = (await second.snapshot()).panels[0]!;
    await first.binding(owner, old.id, false, old.revision);
    await expect(second.binding(owner, old.id, true, old.revision)).rejects.toMatchObject({
      status: 409,
    });
    expect((await other.snapshot()).panels[0]).toMatchObject({ bound: false, enabled: false });
    expect(existsSync(join(elsewhere, ".code-shell/settings.json"))).toBe(false);
    const latest = (await second.snapshot()).panels[0]!;
    await second.binding(owner, latest.id, true, latest.revision);
    expect((await first.snapshot()).panels[0]?.bound).toBe(true);
  });

  test("stale reviewed updates cannot overwrite an independently changed installation", async () => {
    const api = service();
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const old = (await api.snapshot()).panels[0]!;
    writePanel("2.0.0");
    const reviewed = await api.previewUpdate(owner, old.id, old.revision);
    writePanel("3.0.0");
    const replacement = join(root, "replacement");
    mkdirSync(replacement);
    cpSync(join(repo, ".codeshell-panel"), join(replacement, ".codeshell-panel"), {
      recursive: true,
    });
    cpSync(join(repo, "app"), join(replacement, "app"), { recursive: true });
    const local = await previewLocalPanelApp({ kind: "dir", path: replacement });
    await installReviewedLocalPanelApp(
      { kind: "dir", path: replacement },
      local.reviewToken,
      new Date().toISOString(),
      { overwrite: true },
    );
    await expect(api.install(owner, reviewed.reviewToken)).rejects.toMatchObject({ status: 409 });
    expect((await api.snapshot()).panels[0]?.version).toBe("3.0.0");
  });

  test("unsafe source paths and symlinked workspace state cannot cross the selected workspace", async () => {
    const api = service();
    for (const source of [
      { kind: "dir", path: repo },
      { ...input, url: "https://example.com/panel" },
      { ...input, subdir: "../outside" },
      { ...input, url: "https://github.com/codeshell-tests/panels/tree/main/%2e%2e/private" },
    ])
      await expect(api.preview(owner, source)).rejects.toMatchObject({ status: 400 });
    await api.install(owner, (await api.preview(owner, input)).reviewToken, false);
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "settings.json"), '{"custom":"preserve"}');
    const app = (await api.snapshot()).panels[0]!;
    symlinkSync(outside, join(cwd, ".code-shell"));
    await expect(api.snapshot()).rejects.toThrow();
    await expect(api.binding(owner, app.id, true, app.revision)).rejects.toThrow();
    expect(readFileSync(join(outside, "settings.json"), "utf8")).toBe('{"custom":"preserve"}');
  });

  test("unbind and remove validate stale revisions before draining background service holders", async () => {
    const api = service();
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    let app = (await api.snapshot()).panels[0]!;
    let release = panelExecutionGate.enter({
      appId: app.id,
      projectPath: cwd,
      holder: { kind: "service" },
    });
    let drains = 0;
    const unregister = panelExecutionGate.registerServiceDrain(async () => {
      drains++;
      release();
    });
    try {
      await expect(api.binding(owner, app.id, false, "stale")).rejects.toThrow();
      expect(drains).toBe(0);
      await api.binding(owner, app.id, false, app.revision);
      expect(drains).toBe(1);
      app = (await api.snapshot()).panels[0]!;
      expect(app.bound).toBe(false);
      release = panelExecutionGate.enter({
        appId: app.id,
        projectPath: cwd,
        holder: { kind: "service" },
      });
      await expect(api.remove(owner, app.id, "stale")).rejects.toThrow();
      expect(drains).toBe(1);
      await api.remove(owner, app.id, app.revision);
      expect(drains).toBe(2);
      expect((await api.snapshot()).panels).toEqual([]);
    } finally {
      release();
      unregister();
    }
  });

  test("unsupported panels remain installed without exposing them to the workspace", async () => {
    const api = service({ compatibility: () => ({ supported: false, reasons: ["需要桌面进程"] }) });
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const app = (await api.snapshot()).panels[0]!;
    expect(app).toMatchObject({
      bound: false,
      enabled: false,
      compatibility: { supported: false },
    });
    await expect(api.binding(owner, app.id, true, app.revision)).rejects.toMatchObject({
      code: "unsupported",
    });
    await api.remove(owner, app.id, app.revision);
    expect((await api.snapshot()).panels).toEqual([]);
  });

  test("an untrusted project enables no panel, and still updates and removes what is installed", async () => {
    const api = service({ projectPackages: true });
    const project = join(cwd, ".code-shell/settings.json");
    await api.install(owner, (await api.preview(owner, input)).reviewToken);
    const stored = readFileSync(project, "utf8");
    try {
      setProjectTrustResolver(() => false);
      const current = (await api.snapshot()).panels[0]!;
      expect(current).toMatchObject({ bound: false, enabled: false });
      await expect(api.binding(owner, current.id, true, current.revision)).rejects.toMatchObject({
        code: "untrusted_project",
      });

      writePanel("2.0.0");
      const update = await api.previewUpdate(owner, current.id, current.revision);
      await api.install(owner, update.reviewToken);
      const updated = (await api.snapshot()).panels[0]!;
      expect(updated).toMatchObject({ version: "2.0.0", bound: false });
      expect(readFileSync(project, "utf8")).toBe(stored);

      await api.remove(owner, updated.id, updated.revision);
      expect((await api.snapshot()).panels).toEqual([]);
      expect(JSON.parse(readFileSync(project, "utf8")).panelAppBindings).toEqual([]);
    } finally {
      setProjectTrustResolver(null);
    }
  });
});
