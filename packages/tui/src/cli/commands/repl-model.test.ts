import { expect, test } from "bun:test";
import { validateSettings } from "@cjhyy/code-shell-core";
import { Sandbox, TEST_TIMEOUT_MS } from "../../../tests/terminal-sandbox.fixture.js";
import { scheduledConnection } from "./scheduled-tasks.js";

test.skipIf(process.platform === "win32")(
  "interactive startup and the displayed model honor explicit connection options",
  async () => {
    const sandbox = new Sandbox();
    try {
      const terminal = sandbox.launch(sandbox.project("options"), [
        "--model",
        "chosen-model",
        "--base-url",
        sandbox.endpoint("/explicit"),
        "--api-key",
        "fixture-override",
      ]);
      const frame = await terminal.shows("Ask anything");
      expect(frame).toContain("chosen-model");
      await terminal.submit("use the explicit connection");
      const reply = await sandbox.turnWith("use the explicit connection");
      expect(reply.model).toBe("chosen-model");
      expect(reply.path).toStartWith("/explicit/");
      expect(reply.usedFixtureOverride).toBe(true);
      expect(await terminal.exit()).toBe(0);
    } finally {
      await sandbox.close();
    }
  },
  TEST_TIMEOUT_MS,
);

test("a scheduled model overrides interactive flags and missing targets stop before dispatch", () => {
  const settings = validateSettings({
    defaults: { text: "saved" },
    modelConnections: ["saved", "scheduled"].map((id) => ({
      id,
      tag: "text",
      catalogId: "openai",
      model: id + "-model",
      credentialId: "key",
    })),
    credentials: [{ id: "key", catalogId: "openai", apiKey: "test-key" }],
  });
  const pool = new Set(["saved", "scheduled"]);
  function interactive(): never {
    throw new Error("unexpected interactive fallback");
  }
  expect(scheduledConnection(settings, "scheduled", pool, interactive)).toMatchObject({
    llm: { modelKey: "scheduled", model: "scheduled-model", apiKey: "test-key" },
  });
  for (const id of ["missing", "scheduled"]) {
    pool.delete(id);
    const selection = scheduledConnection(settings, id, pool, interactive);
    expect(selection).not.toHaveProperty("llm");
    expect(selection).toMatchObject({
      failure: { reason: "error", stop: { reason: expect.stringContaining(id) } },
    });
  }
});
