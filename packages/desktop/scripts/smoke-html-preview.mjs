import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { desktopMainBuildOptions } from "./build-main.ts";
import { createBunTestEnvironment } from "../../../scripts/bun-test-completion.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), "codeshell-html-preview-")));
const env = createBunTestEnvironment(process.env, root);
const build = join(root, "build");
try {
  await esbuild.build({
    ...desktopMainBuildOptions(),
    entryPoints: [join(desktop, "scripts/smoke-html-preview.fixture.ts")],
    outdir: build,
    // Packaging replaces Desktop's workspace links with copies that lack their dependencies.
    nodePaths: [fileURLToPath(new URL("../../pet/node_modules", import.meta.url))],
  });
  await writeFile(join(build, "package.json"), '{"type":"module"}');
  await symlink(join(desktop, "node_modules"), join(build, "node_modules"), "junction");
  const child = spawn(createRequire(import.meta.url)("electron"), [
    join(build, "smoke-html-preview.fixture.mjs"),
  ], {
    cwd: desktop,
    env: { ...env, CODESHELL_PREVIEW_FIXTURE: root },
    stdio: "inherit",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
  try {
    assert.deepEqual(await once(child, "close"), [0, null]);
    assert.equal(await readFile(join(root, "passed"), "utf8"), "ok");
  } finally {
    clearTimeout(timeout);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
