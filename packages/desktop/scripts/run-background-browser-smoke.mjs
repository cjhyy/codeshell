import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";

const home = mkdtempSync(join(tmpdir(), "cs-browser-smoke-"));
try {
  const run = spawnSync(electron, ["out/smoke-background-browser.mjs", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, CODESHELL_BROWSER_SMOKE_HOME: home },
  });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
