import { checkLoggerAfterSuite } from "../../tests/logger-isolation.fixture.js";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { getLogsDir, logger, setLogsDir } from "./logger.js";

test("default logs dir follows CODE_SHELL_HOME until the override is restored", () => {
  const home = process.env.CODE_SHELL_HOME;
  const root = mkdtempSync(join(tmpdir(), "logger-home-"));
  const previous = setLogsDir(null);
  try {
    process.env.CODE_SHELL_HOME = root;
    expect(getLogsDir()).toBe(join(root, "logs"));
    const fallback = setLogsDir(join(root, "override"));
    process.env.CODE_SHELL_HOME = join(root, "next");
    setLogsDir(fallback);
    expect(getLogsDir()).toBe(join(root, "next", "logs"));
  } finally {
    setLogsDir(previous);
    if (home === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = home;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reused logger creates each new destination and writes only there", () => {
  const root = mkdtempSync(join(tmpdir(), "logger-home-"));
  const sink = logger.child({ cat: "engine" });
  const initial = setLogsDir(join(root, "first"));
  try {
    for (const marker of ["first", "second"]) {
      const dir = join(root, marker);
      if (marker === "second") setLogsDir(dir);
      sink.info(marker);
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, files[0]!), "utf8")).msg).toBe(marker);
    }
  } finally {
    setLogsDir(initial);
    rmSync(root, { recursive: true, force: true });
  }
});

checkLoggerAfterSuite("logger-home");
