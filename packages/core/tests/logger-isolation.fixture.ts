import { expect, test } from "bun:test";
import { join } from "node:path";
import { getLogsDir } from "../src/logging/logger.js";

/** A subsequent suite can point its own settings elsewhere in this same process. */
export function checkLoggerAfterSuite(name: string): void {
  test(`${name} leaves the preload log directory pinned`, () => {
    const home = process.env.CODE_SHELL_HOME;
    const pinned = process.env.CODE_SHELL_TEST_HOME!;
    try {
      process.env.CODE_SHELL_HOME = join(pinned, "later-suite");
      expect(getLogsDir()).toBe(join(pinned, "logs"));
    } finally {
      if (home === undefined) delete process.env.CODE_SHELL_HOME;
      else process.env.CODE_SHELL_HOME = home;
    }
  });
}
