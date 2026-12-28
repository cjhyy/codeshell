import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

for (const language of ["zh", "en"]) {
  test.each(["settings-pages", "picked-projects", "own-pages", "saves"])(
    `%s of a project without trust (${language})`,
    (scenario) => {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          fileURLToPath(new URL("./ProjectTrustNotice.fixture.tsx", import.meta.url)),
          scenario,
          language,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
        exitCode: 0,
        stderr: "",
      });
    },
  );
}
