import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("a phone that could not be deleted for good says so, stays listed and can be deleted again", () => {
  const { exitCode, stderr } = Bun.spawnSync({
    cmd: [
      process.execPath,
      fileURLToPath(new URL("./MobileRemoteSection.interaction.fixture.tsx", import.meta.url)),
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
});
