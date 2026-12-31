import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox, TEST_TIMEOUT_MS } from "../../tests/terminal-sandbox.fixture.js";

let sandbox: Sandbox;
afterEach(() => sandbox?.close());

function saved(mode: "plan" | "default" | "bypassPermissions") {
  sandbox = new Sandbox();
  const project = sandbox.project("resume-settings");
  const manager = sandbox.savedSessions();
  const { state, transcript } = manager.create(project, "model-large", "deepseek", "tui-test");
  state.ownPermission = mode;
  manager.saveState(state);
  transcript.appendMessage("user", "saved conversation");
  return project;
}

function crossProject() {
  const target = saved("default");
  const origin = sandbox.project("other");
  mkdirSync(join(sandbox.state, "desktop"), { recursive: true });
  writeFileSync(
    join(sandbox.state, "desktop", "trust.json"),
    JSON.stringify({ [target]: "trusted", [origin]: "trusted" }),
  );
  for (const [cwd, marker] of [
    [target, "PROJECT-TARGET"],
    [origin, "PROJECT-ORIGIN"],
  ]) {
    mkdirSync(join(cwd, ".code-shell"), { recursive: true });
    writeFileSync(
      join(cwd, ".code-shell", "settings.json"),
      JSON.stringify({ ...sandbox.models("/" + marker), agent: { appendSystemPrompt: marker } }),
    );
  }
  return origin;
}

describe.skipIf(process.platform === "win32")("terminal resume settings", () => {
  test(
    "cross-project resume reads the selected project's trusted settings",
    async () => {
      const origin = crossProject();
      const terminal = sandbox.launch(origin);
      await terminal.submit("/resume tui-test");
      await terminal.shows("Resumed session tui-test");
      await terminal.submit("the restored project");
      const reply = await sandbox.turnWith("the restored project");
      expect(reply.path).toContain("/PROJECT-TARGET/");
      expect(reply.model).toBe("model-large");
      expect(reply.text.includes("PROJECT-TARGET")).toBe(true);
      expect(reply.text.includes("PROJECT-ORIGIN")).toBe(false);
      await terminal.submit("/config set context.maxTokens 65536");
      await terminal.shows("Saved context.maxTokens");
      await terminal.submit("after changing settings");
      const reloaded = await sandbox.turnWith("after changing settings");
      expect(reloaded.text.includes("PROJECT-TARGET")).toBe(true);
      expect(reloaded.text.includes("PROJECT-ORIGIN")).toBe(false);
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  for (const command of ["repl", "run"]) {
    test(
      `${command} --resume applies the explicit model to the saved project's connection`,
      async () => {
        const origin = crossProject();
        const flags = ["--resume", "tui-test", "--model", "model-explicit"];
        const prompt = "continue in the other project";
        if (command === "run") {
          const result = await sandbox.run(origin, "run", ...flags, prompt);
          expect(result.code, result.stderr).toBe(0);
        } else {
          const terminal = sandbox.launch(origin, flags);
          await terminal.submit(prompt);
          await sandbox.turnWith(prompt);
          expect(await terminal.exit()).toBe(0);
        }
        const reply = await sandbox.turnWith(prompt);
        expect(reply.model).toBe("model-explicit");
        expect(reply.path).toContain("/PROJECT-TARGET/");
        expect(reply.text).toContain("PROJECT-TARGET");
        expect(reply.text).not.toContain("PROJECT-ORIGIN");
        expect(sandbox.savedSessions().readSessionState("tui-test")?.ownPermission).toBe("default");
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "--resume accepts a connection configured only in the saved project",
    async () => {
      const origin = crossProject();
      writeFileSync(join(sandbox.state, "settings.json"), "{}");
      writeFileSync(join(origin, ".code-shell", "settings.json"), "{}");
      const terminal = sandbox.launch(origin, ["--resume", "tui-test"]);
      expect(await terminal.draws(/Ask anything|OpenRouter/)).toContain("Ask anything");
      await terminal.submit("use the saved connection");
      const reply = await sandbox.turnWith("use the saved connection");
      expect(reply.model).toBe("model-large");
      expect(reply.path).toContain("/PROJECT-TARGET/");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "run restores the session and respects explicit overrides",
    async () => {
      const cwd = saved("default");
      const run = async (...args: string[]) => {
        const result = await sandbox.run(cwd, "run", "--resume", "tui-test", ...args, "hello");
        expect(result.code, result.stderr).toBe(0);
        const state = sandbox.savedSessions().readSessionState("tui-test");
        return [state?.ownPermission, state?.model];
      };
      expect(await run()).toEqual(["default", "model-large"]);
      expect(await run("--permission-mode", "plan", "--model", "model-small")).toEqual([
        "plan",
        "model-small",
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  for (const exclusive of [false, true]) {
    test(
      "cross-project /clear resets " + (exclusive ? "project-only model" : "permission"),
      async () => {
        const target = saved("bypassPermissions");
        const origin = sandbox.project("origin");
        mkdirSync(join(sandbox.state, "desktop"), { recursive: true });
        writeFileSync(
          join(sandbox.state, "desktop", "trust.json"),
          JSON.stringify({ [target]: "trusted", [origin]: "trusted" }),
        );
        for (const project of [origin, target]) mkdirSync(join(project, ".code-shell"));
        writeFileSync(
          join(origin, ".code-shell", "settings.json"),
          JSON.stringify({ permissions: { defaultMode: "default" } }),
        );
        if (exclusive) {
          const manager = sandbox.savedSessions();
          const state = manager.readSessionState("tui-test")!;
          state.model = "model-target";
          manager.saveState(state);
          writeFileSync(
            join(target, ".code-shell", "settings.json"),
            JSON.stringify({
              credentials: [
                {
                  id: "target",
                  catalogId: "deepseek",
                  apiKey: "fixture",
                  baseUrl: sandbox.endpoint("/TARGET"),
                },
              ],
              modelConnections: [
                {
                  id: "only",
                  catalogId: "deepseek",
                  tag: "text",
                  credentialId: "target",
                  model: "model-target",
                },
              ],
              defaults: { text: "only" },
            }),
          );
        }
        const terminal = sandbox.launch(origin);
        await terminal.submit("/resume tui-test");
        await terminal.shows("Resumed session tui-test");
        await terminal.submit("run in second project");
        expect((await sandbox.turnWith("run in second project")).model).toBe(
          exclusive ? "model-target" : "model-large",
        );
        await terminal.shows("Noted.");
        await terminal.submit("/clear");
        await terminal.submit("/permissions");
        const mode = await terminal.shows("Current mode");
        if (!exclusive) expect(mode).toContain("Current mode: default");
        await terminal.submit("back at origin");
        const answer = await sandbox.turnWith("back at origin");
        expect(answer.model).toBe("model-small");
        expect(answer.text).not.toContain("run in second project");
        expect(await terminal.exit()).toBe(0);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "--resume opens in the saved mode and model",
    async () => {
      const cwd = saved("plan");
      const terminal = sandbox.launch(cwd, ["--resume", "tui-test"]);
      await terminal.submit("/permissions");
      expect(await terminal.shows("Current mode")).toContain("Current mode: plan");
      await terminal.submit("hello again");
      expect((await sandbox.turnWith("hello again")).model).toBe("model-large");
      await terminal.shows("Noted.");
      expect(await terminal.screen()).toContain("model-large");
      await terminal.submit("/clear");
      await terminal.submit("/permissions");
      expect(await terminal.shows("Current mode")).toContain("Current mode: plan");
      await terminal.submit("same project again");
      expect((await sandbox.turnWith("same project again")).model).toBe("model-large");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/resume does not carry the previous session's permissions or model",
    async () => {
      const cwd = saved("plan");
      const terminal = sandbox.launch(cwd, ["--permission-mode", "bypassPermissions"]);
      await terminal.submit("/resume");
      await terminal.shows("Resume session");
      terminal.press("\r");
      await terminal.shows("Resumed session tui-test");
      await terminal.submit("/permissions");
      expect(await terminal.shows("Current mode")).toContain("Current mode: plan");
      await terminal.submit("switching conversations");
      expect((await sandbox.turnWith("switching conversations")).model).toBe("model-large");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
