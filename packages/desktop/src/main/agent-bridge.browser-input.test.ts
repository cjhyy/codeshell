import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunTestEnvironment } from "../../../../scripts/bun-test-completion.mjs";

test("a click whose tool call ended while the user was typing never reaches the page", () => {
  const directory = mkdtempSync(join(tmpdir(), "browser-input-"));
  try {
    const { status, signal, stdout, stderr } = spawnSync(
      process.execPath,
      [join(import.meta.dir, "__fixtures__/agent-bridge-browser-input.mjs")],
      { env: createBunTestEnvironment(process.env, directory), encoding: "utf8", timeout: 90_000 },
    );
    if (status !== 0) throw new Error(`fixture failed (${status ?? signal}): ${stderr}\n${stdout}`);
    const { outcomes, shown } = JSON.parse(stdout);
    const unknownOutcome = "outcome is unknown. Observe the current page";
    const clicked = { answer: expect.stringMatching(/^Clicked /), received: 1 };
    const expected = {
      before: clicked,
      timedOut: { answer: expect.stringContaining(unknownOutcome), received: 0 },
      cancelled: { answer: expect.stringContaining(unknownOutcome), received: 0 },
      after: clicked,
    };
    expect(outcomes).toEqual({
      conversation: expected,
      externalCli: expected,
      scheduledJob: expected,
    });
    // The worker's withdrawals are private to the two processes, like its browser requests.
    expect(shown).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 100_000);
