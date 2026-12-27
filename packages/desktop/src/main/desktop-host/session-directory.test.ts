import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { desktopDirectoryAuthority } from "./session-directory.js";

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
