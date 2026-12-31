/**
 * Sessions of the interactive terminal, driven through the real `code-shell` entry. What a
 * terminal's session holds is read from the requests it sends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  Sandbox,
  SUMMARY,
  TEST_TIMEOUT_MS,
  type ModelRequest,
} from "../../tests/terminal-sandbox.fixture.js";

/** Which of the words the user typed the model was shown, in the order asked for. */
function shown(request: ModelRequest, ...words: string[]): string[] {
  return words.filter((word) => request.text.includes(word));
}

let sandbox: Sandbox;
afterEach(() => sandbox?.close());

describe.skipIf(process.platform === "win32")("sessions of the interactive terminal", () => {
  test(
    "before the first turn the selected read-only mode matches the live Session",
    async () => {
      sandbox = new Sandbox();
      const terminal = sandbox.launch(sandbox.project("first-mode"), [
        "--permission-mode",
        "bypassPermissions",
      ]);
      await terminal.shows("Ask anything");
      const starting = await terminal.screen();
      terminal.press("\x1b[Z");
      await terminal.shows("plan", "bypass permissions");
      await terminal.submit("/permissions");
      const current = await terminal.shows("Current mode");
      expect(current).toContain("Current mode: plan");
      expect(starting).toContain("bypass permissions");
      await terminal.submit("/permissions default");
      await terminal.shows("Permission mode:");
      expect(await terminal.screen()).toContain("ask before edits");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the terminal honors an explicitly saved mode and a command line override",
    async () => {
      sandbox = new Sandbox();
      sandbox.saveSettings({ permissions: { defaultMode: "plan" } });
      const project = sandbox.project("saved-mode");
      const first = sandbox.launch(project);
      await first.submit("/permissions");
      expect(await first.shows("Current mode")).toContain("Current mode: plan");
      expect(await first.exit()).toBe(0);
      const second = sandbox.launch(project, ["--permission-mode", "default"]);
      await second.submit("/permissions");
      expect(await second.shows("Current mode")).toContain("Current mode: default");
      expect(await second.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "terminals open at the same time in two projects do not share a session",
    async () => {
      sandbox = new Sandbox();
      const firstProject = sandbox.project("first-project");
      const secondProject = sandbox.project("second-project");

      const first = sandbox.launch(firstProject);
      await first.submit("the first word is alpaca");
      await sandbox.turnWith("alpaca");

      // The first terminal is still open.
      const second = sandbox.launch(secondProject, ["--permission-mode", "bypassPermissions"]);
      await second.submit("which directory is this");
      const asked = await sandbox.turnWith("which directory");
      expect(shown(asked, "alpaca")).toEqual([]);
      const answered = await sandbox.turnWith('"role":"tool"');
      expect(JSON.stringify(answered.messages.at(-1))).toContain(secondProject);

      await first.submit("the second word is beluga");
      const continued = await sandbox.turnWith("beluga");
      expect(shown(continued, "alpaca", "which directory")).toEqual(["alpaca"]);

      expect([await first.exit(), await second.exit()]).toEqual([0, 0]);
      expect(sandbox.savedSessionIds(firstProject)).toHaveLength(1);
      expect(sandbox.savedSessionIds(secondProject)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "clearing the screen after logout cannot restore credentials from launch",
    async () => {
      sandbox = new Sandbox();
      const terminal = sandbox.launch(sandbox.project("logout"));
      await terminal.submit("/logout");
      await terminal.shows("Cleared saved auth");
      await terminal.submit("/clear");
      await terminal.submit("answer after logout");
      const outcome = await terminal.shows("Selected model connection", "Noted.");
      expect(sandbox.requests).toHaveLength(0);
      expect(outcome).not.toContain("Noted.");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a CLI model override reaches the first interactive request with an existing catalog",
    async () => {
      sandbox = new Sandbox();
      const terminal = sandbox.launch(sandbox.project("override"), ["--model", "model-from-flag"]);
      await terminal.submit("the word is zephyr");
      expect((await sandbox.turnWith("zephyr")).model).toBe("model-from-flag");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a model picked before the first message answers it and stays after /clear",
    async () => {
      sandbox = new Sandbox();
      const project = sandbox.project("project");
      const terminal = sandbox.launch(project);
      await terminal.submit("/model large");
      const switched = await terminal.shows("Switched to", "Failed to switch");
      await terminal.submit("the first word is alpaca");
      const first = await sandbox.turnWith("alpaca");

      // More new sessions than a terminal keeps loaded.
      sandbox.saveSettings({ agent: { appendSystemPrompt: "Answer like a librarian." } });
      for (let i = 0; i < 6; i++) await terminal.submit("/clear");
      await terminal.submit("the second word is beluga");
      const second = await sandbox.turnWith("beluga");

      expect({
        saidSwitched: switched.includes("Switched to"),
        first: first.model,
        second: second.model,
        secondIsShown: shown(second, "alpaca", "librarian"),
        sessions: sandbox.savedSessionIds(project).length,
      }).toEqual({
        saidSwitched: true,
        first: "model-large",
        second: "model-large",
        secondIsShown: ["librarian"],
        sessions: 2,
      });
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "--resume continues an earlier session, /compact summarizes it, /resume finds it after /clear",
    async () => {
      sandbox = new Sandbox();
      // Earlier versions kept every terminal conversation in this one session.
      const { transcript } = sandbox
        .savedSessions()
        .create(sandbox.project("project"), "model-small", "deepseek", "tui-main");
      for (let i = 0; i < 12; i++) {
        transcript.appendMessage("user", `fact ${i}: ${"detail ".repeat(60)}`);
        transcript.appendMessage("assistant", `fact ${i} is noted`);
      }

      const terminal = sandbox.launch(sandbox.project("elsewhere"), ["--resume", "tui-main"]);
      await terminal.submit("/compact");
      const compacted = await terminal.shows("Compacted:", "already compact", "Compaction failed");
      const summaries = sandbox.requests.filter((request) => request.isSummary);
      await terminal.submit("the first word is alpaca");
      const continued = await sandbox.turnWith("alpaca");

      await terminal.submit("/clear");
      await terminal.submit("the second word is beluga");
      const cleared = await sandbox.turnWith("beluga");

      await terminal.submit("/resume");
      const list = await terminal.shows("Resume session", "No sessions to resume");
      expect({
        saidCompacted: compacted.includes("Compacted:"),
        summaryRequests: summaries.length,
        continued: shown(continued, SUMMARY, "fact 3:"),
        cleared: shown(cleared, SUMMARY, "alpaca"),
        listed: list.includes("the first word is alpaca"),
      }).toEqual({
        saidCompacted: true,
        summaryRequests: 1,
        continued: [SUMMARY],
        cleared: [],
        listed: true,
      });

      const chosen = /❯ [^\r\n]*alpaca/;
      if (!chosen.test(list)) terminal.press("\x1b[B");
      await terminal.shows(chosen);
      terminal.press("\r");
      await terminal.shows("Resumed session tui-main");
      await terminal.submit("the third word is cassowary");
      const resumed = await sandbox.turnWith("cassowary");
      expect(shown(resumed, "alpaca", "beluga")).toEqual(["alpaca"]);
    },
    TEST_TIMEOUT_MS,
  );
});
