import { expect, test } from "bun:test";
import { runHostProcessFixture } from "../../../../../tests/helpers/host-process-fixture.js";

test("room authority, pending approvals and process ownership survive a real utility restart", async () => {
  const output = await runHostProcessFixture("hosted-rooms");
  expect(output).toContain("PASS hosted rooms");
  if (process.platform !== "win32") {
    expect(output).toContain("DK10 hosted CLI");
    expect(output).toContain('"launches":3');
  }
}, 40_000);
