import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";

const home = mkdtempSync(join(tmpdir(), "cs-browser-smoke-"));
try {
  if (process.argv.includes("--panel-pointer")) {
    const { build } = await import("esbuild");
    await build({
      entryPoints: ["scripts/panel-pointer-fixture.tsx"],
      outfile: join(home, "panel-pointer-fixture.js"),
      bundle: true,
      platform: "browser",
      define: { "process.env.NODE_ENV": '"production"' },
    });
  }
  const run = spawnSync(electron, ["out/smoke-background-browser.mjs", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, CODESHELL_BROWSER_SMOKE_HOME: home },
  });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
