import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { cleanupAttachments, stageImageDataUrl } from "@cjhyy/code-shell-server/storage";
import { desktopDirectoryAuthority, interruptDirectoryTurn } from "./session-directory.js";

test("a Session follows its project's defaults only once the project is trusted", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "directory-defaults-")));
  const restoreHome = setTestHome(join(root, "home"));
  const project = join(root, "project");
  for (const [directory, defaultMode] of [
    [join(root, "home"), "default"],
    [project, "acceptEdits"],
  ] as const) {
    mkdirSync(join(directory, ".code-shell"), { recursive: true });
    writeFileSync(
      join(directory, ".code-shell", "settings.json"),
      JSON.stringify({ permissions: { defaultMode } }),
    );
  }
  const authority = desktopDirectoryAuthority(
    { live: () => ({}), external: async () => [], visibility: () => 0 } as never,
    {
      projects: async () => [
        { id: "project", name: "", revision: 1, roots: [{ id: "root", path: project }] },
      ],
      visible: () => true,
      capture: async () => ({}),
    } as never,
  );
  const defaults = async () => {
    await authority.projects("project");
    const view = await authority.present!({
      sessionId: "session",
      projectId: "project",
      rootId: "root",
      mainRoot: project,
      cwd: project,
    } as never);
    return view?.defaults;
  };
  try {
    setProjectTrustResolver(() => false);
    expect(await defaults()).toEqual({ user: { permission: "default" }, project: {} });
    setProjectTrustResolver(() => true);
    expect(await defaults()).toEqual({
      user: { permission: "default" },
      project: { permission: "acceptEdits" },
    });
  } finally {
    setProjectTrustResolver(null);
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a queued image survives next-day startup cleanup but still expires as sent", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "queued-image-")));
  try {
    const sessionId = "queued";
    const dataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const photo = await stageImageDataUrl({ cwd, sessionId, dataUrl, origin: "paste" });
    const draft = await stageImageDataUrl({ cwd, sessionId: "draft", dataUrl, origin: "paste" });
    const auth = desktopDirectoryAuthority({} as never, { principal: "desktop" } as never);
    await auth.retainQueuedAttachments?.(cwd, sessionId, [photo, draft], () => {});
    const day = 24 * 60 * 60 * 1000;
    await cleanupAttachments({ cwd, now: Date.now() + day + 100 });
    expect(existsSync(draft.absPath)).toBe(false);
    expect(existsSync(photo.absPath)).toBe(true);
    await cleanupAttachments({ cwd, now: Date.now() + 31 * day });
    expect(existsSync(photo.absPath)).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("guide targets the exact external epoch and never falls back to the native worker on mismatch", async () => {
  const native: string[][] = [];
  const worker = {
    async interruptWork(id: string, run: string) {
      native.push([id, run]);
      return true;
    },
  };
  const external: unknown[][] = [];
  const connection = {
    view: () => ({
      live: true, retained: false, active: true, running: true, runActive: true,
      runId: "target", runtimeEpoch: 12, faulted: false, goalToolsAvailable: true,
      queuedAtTerminal: 0,
    }),
    async interrupt(...args: unknown[]) {
      external.push(args);
    },
  };
  expect(await interruptDirectoryTurn("s", "stale", connection, worker)).toBe(false);
  expect(await interruptDirectoryTurn("s", "target", connection, worker)).toBe(true);
  expect(external).toEqual([
    ["s", undefined, { runId: "target", runtimeEpoch: 12 }, { keepGoal: true }],
  ]);
  expect(native).toEqual([]);
  expect(await interruptDirectoryTurn("s", "native", undefined, worker)).toBe(true);
  expect(native).toEqual([["s", "native"]]);
});
