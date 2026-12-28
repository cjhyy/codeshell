import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  settingsSession,
  type SettingsLayer,
  type SettingsRunOptions,
} from "../../tests/settings-run.fixture.js";
import type { PermissionDecision, PermissionRule } from "../types.js";

let session: ReturnType<typeof settingsSession> | undefined;
afterEach(() => {
  session?.dispose();
  session = undefined;
});

function open(options?: SettingsRunOptions) {
  return (session = settingsSession(options));
}

const LAYERS = ["user", "project", "local"] as const;
const write = (decision: PermissionDecision, file?: string): PermissionRule => ({
  tool: "Write",
  decision,
  ...(file ? { argsPattern: { file_path: file } } : {}),
});
const rules = (...list: PermissionRule[]) => ({ permissions: { rules: list } });

describe("permission rules of several settings layers", () => {
  const choices = ["deny", "ask", "allow", undefined] as const;
  const combinations = choices.flatMap((user) =>
    choices.flatMap((project) => choices.map((local) => ({ user, project, local }))),
  );

  test.each(combinations)("user $user, project $project, local $local", async (decisions) => {
    const { asked, cwd, write: save, startRun } = open();
    const present = LAYERS.map((layer) => decisions[layer]);
    for (const layer of LAYERS) if (decisions[layer]) save(layer, rules(write(decisions[layer]!)));

    const result = await startRun()("Write", { file_path: "out.txt", content: "x" });

    // The strictest layer decides. Without any rule this tool asks, and the answer here is no.
    const expected =
      (["deny", "ask", "allow"] as const).find((it) => present.includes(it)) ?? "ask";
    expect(asked).toHaveLength(expected === "ask" ? 1 : 0);
    expect(existsSync(join(cwd, "out.txt"))).toBe(expected === "allow");
    if (expected === "deny") expect(result.error).toBe("Permission denied for tool: Write");
  });

  test("the order inside a file and inside the merged list follows the same rule", async () => {
    const { permissionController, write: save, startRun, cwd } = open();
    save("managed", rules(write("deny", "managed")));
    save("user", rules(write("allow"), write("deny", "user-1"), write("deny", "user-2")));
    save("project", rules(write("allow", "project-1"), write("ask", "project-1")));
    save("local", rules(write("allow", "local"), write("deny", "local")));

    const own = permissionController
      .getPermissionRules()
      .filter((rule) => rule.tool === "Write")
      .map((rule) => `${rule.decision} ${rule.argsPattern?.file_path ?? "any"}`);
    expect(own).toEqual([
      "deny local",
      "deny user-1",
      "deny user-2",
      "deny managed",
      "ask project-1",
      "allow local",
      "allow project-1",
      "allow any",
    ]);

    const call = startRun();
    expect((await call("Write", { file_path: "user-1.txt", content: "x" })).isError).toBe(true);
    expect((await call("Write", { file_path: "other.txt", content: "x" })).isError).toBeFalsy();
    expect(readFileSync(join(cwd, "other.txt"), "utf8")).toBe("x");
  });

  test("a layer cannot take back another layer's rules with null", async () => {
    const { write: save, startRun } = open({ mode: "acceptEdits" });
    save("user", rules(write("deny")));
    save("project", { permissions: null });
    save("local", { permissions: { rules: null } });
    expect((await startRun()("Write", { file_path: "a.txt", content: "x" })).error).toBe(
      "Permission denied for tool: Write",
    );
  });

  test("allowing a tool for the project leaves the user's denials in force", async () => {
    const { answerWith, asked, files, write: save, startRun } = open();
    save("user", rules(write("deny", "secret/")));
    answerWith({ approved: true, scope: "project" });

    const call = startRun();
    expect((await call("Write", { file_path: "a.txt", content: "x" })).isError).toBeFalsy();
    expect(asked).toHaveLength(1);
    expect(JSON.parse(readFileSync(files.local, "utf8")).permissions.rules).toMatchObject([
      { tool: "Write", decision: "allow" },
    ]);

    // For the rest of this run, and in every later one.
    for (const next of [call, startRun()]) {
      expect((await next("Write", { file_path: "b.txt", content: "x" })).isError).toBeFalsy();
      expect((await next("Write", { file_path: "secret/a.txt", content: "x" })).error).toBe(
        "Permission denied for tool: Write",
      );
    }
    expect(asked).toHaveLength(1);
  });

  test.each(["project", "local"] as const)(
    "an untrusted project's %s file can refuse and ask, never allow",
    async (layer: SettingsLayer) => {
      const { asked, write: save, startRun } = open({ untrusted: true, mode: "acceptEdits" });
      save("user", rules(write("deny", "user/")));
      save(
        layer,
        rules(write("allow", "user/"), write("deny", "theirs/"), write("ask", "check/"), {
          tool: "Bash",
          decision: "allow",
        }),
      );
      const call = startRun();
      const file = (path: string) => call("Write", { file_path: path, content: "x" });
      expect((await file("user/a.txt")).error).toBe("Permission denied for tool: Write");
      expect((await file("theirs/a.txt")).error).toBe("Permission denied for tool: Write");
      expect((await file("other.txt")).isError).toBeFalsy();
      expect(asked).toHaveLength(0);
      expect((await file("check/a.txt")).isError).toBe(true);
      expect((await call("Bash", { command: "touch made" })).isError).toBe(true);
      expect(asked.map((request) => request.toolName)).toEqual(["Write", "Bash"]);
    },
  );
});

describe("limits in damaged settings layers", () => {
  test("one broken rule keeps both a valid denial and the other settings", async () => {
    const { asked, write: save, startRun, cwd } = open({ mode: "acceptEdits" });
    save("user", { permissions: { rules: [
      { tool: "Write", decision: 42 },
      write("deny", "private-fixture/"),
      write("allow"),
    ] } });
    const call = startRun();
    await call("Write", { file_path: "private-fixture/x", content: "x" });
    expect(asked).toHaveLength(0);
    await call("Write", { file_path: "unclassified", content: "x" });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.description).toContain("permissions.rules[0].decision");
    expect(existsSync(join(cwd, "unclassified"))).toBe(false);
    expect(existsSync(join(cwd, "private-fixture/x"))).toBe(false);
  });

  test.each(["acceptEdits", "bypassPermissions"] as const)(
    "a damaged sandbox needs an explicit decision even under %s", async (mode) => {
      const { asked, write: save, startRun, cwd } = open({ mode });
      save("user", '{"sandbox": {"mode": "auto",');
      await startRun()("Write", { file_path: "held", content: "x" });
      expect(asked).toHaveLength(1);
      expect(asked[0]?.description).toContain("settings.json");
      expect(existsSync(join(cwd, "held"))).toBe(false);
    },
  );
});

test("full access in the Session cannot supply grants to a narrower live ceiling", async () => {
  const { cwd, permissionController } = open({ mode: "bypassPermissions" });
  const { PermissionClassifier } = await import("../tool-system/permission.js");
  const permission = new PermissionClassifier(
    permissionController.getPermissionRules(), "bypassPermissions", undefined, undefined, cwd,
  );
  permission.setCeiling(() => ["default"]);
  expect(permission.classify("Write", { file_path: "test.txt" })).toBe("ask");
  expect(permission.classify("Bash", { command: "npm run build" })).toBe("ask");
  expect(permission.classify("Bash", { command: "ls" })).toBe("allow");
});
