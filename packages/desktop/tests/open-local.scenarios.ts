/**
 * Every way a click reaches the computer's default apps, driven from
 * panel-app-main.test.ts (the isolated Electron-mock process) so this file adds
 * no module mock. Panels have their own tests there, beside their confirmation.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { panelAppElectronMock } from "./panel-app-electron-mock.js";

/** A script, a program without an extension, and links that name them like documents. */
const PROGRAMS = ["setup.command", "build", "photo.png", "manual.pdf"];

export function registerOpenLocalScenarios(): void {
  let folder = "";

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-open-local-")));
    writeFileSync(join(folder, "notes.md"), "# notes\n");
    for (const name of ["setup.command", "build"])
      writeFileSync(join(folder, name), "x\n", { mode: 0o755 });
    symlinkSync("setup.command", join(folder, "photo.png"));
    symlinkSync("build", join(folder, "manual.pdf"));
    mkdirSync(join(folder, "Setup.app", "Contents", "MacOS"), { recursive: true });
    panelAppElectronMock.openedPaths.length = panelAppElectronMock.revealedPaths.length = 0;
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  // Chat names one file it checked, the terminal shows files itself, and a menu does neither.
  test.each([
    ["chat", { requireFile: true }, "revealed"],
    ["the terminal", { inApp: true }, "in-app"],
    ["a menu", undefined, "revealed"],
  ])("%s opens a document and never starts a program", async (_entry, options, shown) => {
    const { registerWorkspaceFilesIpc } = await import("../src/main/workspace-files-ipc.js");
    registerWorkspaceFilesIpc({} as never);
    const open = (name: string) =>
      panelAppElectronMock.ipcHandlers.get("shell:openPath")!(
        { sender: panelAppElectronMock.trustedSender },
        join(folder, name),
        undefined,
        options,
      );

    for (const name of PROGRAMS) expect(await open(name)).toBe(shown);
    if (process.platform === "darwin" && !options?.requireFile)
      expect(await open("Setup.app")).toBe("revealed");
    expect(panelAppElectronMock.openedPaths).toEqual([]);

    expect(await open("notes.md")).toBe("opened");
    expect(panelAppElectronMock.openedPaths).toEqual([join(folder, "notes.md")]);
  });

  test("a Mimi notice answered from a phone opens a document and never starts a program", async () => {
    const { startMimiDecisions } = await import("../src/main/shell/mimi-owner-decisions.js");
    const sessionId = "open-local-notice";
    const session = join(sessionsRoot(), sessionId);
    mkdirSync(session, { recursive: true });
    writeFileSync(join(session, "state.json"), JSON.stringify({ sessionId, cwd: folder }));
    const names = [...PROGRAMS, "notes.md"];
    const record = {
      recordId: "notice",
      kind: "session.done",
      createdAt: Date.now(),
      facts: {},
      actions: {
        code: "N1",
        family: "open",
        sessionId,
        runtime: "native",
        expiresAt: Date.now() + 60_000,
        artifacts: names.map((name) => ({ kind: "file", path: join(folder, name) })),
      },
    };
    const located: string[] = [];
    const decisions = startMimiDecisions({
      options: {
        revealSessionWindow: (id: string) => located.push(id),
        pendingMobileApprovals: { replayForMimi: async () => [] },
        externalRuntime: {},
      },
      notices: {
        router: { actionRecord: () => record },
        decisions: { onBlocked: () => () => {} },
        externalDecisions: { read: () => [], isExternal: () => false },
      },
      longTaskStore: { getSnapshot: async () => ({ tasks: [] }) },
      aggregator: {
        getSnapshot: () => ({ pending: [], sessions: [] }),
        subscribe: () => () => {},
      },
    } as never);
    try {
      const answers: string[] = [];
      for (const index of names.keys())
        answers.push(await decisions.actOnNotice({ code: "N1", action: "open", index: index + 1 }));
      for (const answer of answers.slice(0, 2))
        expect(answer).toContain("已在电脑上显示它所在的文件夹");
      // The phone surface rejects links even within the workspace. It locates
      // the conversation instead of sending the path to a default application.
      for (const answer of answers.slice(2, -1)) expect(answer).toContain("只在电脑上打开了这个会话");
      expect(located).toEqual([sessionId, sessionId]);
      expect(answers.at(-1)).toBe("在电脑上开好了。");
    } finally {
      decisions.stop();
      rmSync(session, { recursive: true, force: true });
    }
    expect(panelAppElectronMock.openedPaths).toEqual([join(folder, "notes.md")]);
    expect(panelAppElectronMock.revealedPaths).toEqual(
      ["setup.command", "build"].map((name) => join(folder, name)),
    );
  });
}
