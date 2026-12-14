import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { RUNTIME_SCENARIOS } from "./DigitalHumanEditorRuntime.scenarios";

function runFixture(file: string, scenario: string) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, fileURLToPath(new URL(file, import.meta.url)), scenario],
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, stderr: result.stderr.toString() };
}

describe("digital-human editor runtime preference", () => {
  test.each(RUNTIME_SCENARIOS)("%s", (scenario) => {
    expect(runFixture("./DigitalHumanEditorDialog.fixture.tsx", scenario)).toEqual({
      exitCode: 0,
      stderr: "",
    });
  });
});

describe("DK-25 starter cards", () => {
  test.each([
    "double-click-once",
    "wrap-emits-choice",
    "unavailable-disabled",
    "refresh-only",
    "model-pick",
  ])("%s", (scenario) => {
    expect(runFixture("./StarterBaseCards.fixture.tsx", scenario)).toEqual({
      exitCode: 0,
      stderr: "",
    });
  });
});
