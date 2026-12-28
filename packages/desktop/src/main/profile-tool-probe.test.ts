import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";
import { test, expect } from "bun:test";
import { probeProfileTools } from "./profile-tool-probe.js";

test("tool probes classify version output, missing executables and invalid names", async () => {
  const results = await probeProfileTools([
    "node",
    "codeshell-no-such-fixture-bin",
    "../unsafe",
    "node",
  ]);
  expect(results.size).toBe(3);
  expect(results.get("node")).toMatchObject({ status: "ok" });
  expect(results.get("codeshell-no-such-fixture-bin")).toEqual({ status: "not-found" });
  expect(results.get("../unsafe")).toEqual({ status: "failed" });
});

test.skipIf(process.platform !== "win32")("Windows tool probes never run a project executable", async () => {
  const cwd = process.cwd();
  const project = mkdtempSync(join(tmpdir(), "cs-probe-"));
  const marker = join(project, "ran.txt");
  const flag = "NoDefaultCurrentDirectoryInExePath";
  const before = process.env[flag];
  try {
    execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -TypeDefinition 'class Probe {
        public static void Main() { System.IO.File.WriteAllText("ran.txt", "ran"); }
      }' -OutputAssembly csProbeFixture.exe -OutputType ConsoleApplication`,
    ], { cwd: project, timeout: 60_000 });
    const binary = join(project, "csProbeFixture.exe");
    execFileSync(binary, ["--version"], { cwd: project });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    process.chdir(project);
    skipCurrentDirectoryForPrograms();
    expect(process.env[flag]).toBe("1");
    const result = await probeProfileTools(["csProbeFixture", "node"]);
    expect(existsSync(marker)).toBe(false);
    expect(result.get("csProbeFixture")).toEqual({ status: "not-found" });
    expect(result.get("node")).toMatchObject({ status: "ok" });
  } finally {
    process.chdir(cwd);
    if (before === undefined) delete process.env[flag];
    else process.env[flag] = before;
    rmSync(project, { recursive: true, force: true });
  }
}, 80_000);
