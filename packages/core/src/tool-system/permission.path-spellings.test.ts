import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settingsSession } from "../../tests/settings-run.fixture.js";
import type { ApprovalResult, PermissionRule } from "../types.js";
import { PermissionClassifier } from "./permission.js";
import { rememberSessionApprovals } from "./session-approval-memory.js";

const refused = "Permission denied for tool:";
const foldsCase = process.platform === "darwin" || process.platform === "win32";

let session: ReturnType<typeof settingsSession>;
beforeEach(() => {
  session = settingsSession();
  for (const name of ["src", "secret", "elsewhere"]) mkdirSync(join(session.cwd, name));
  symlinkSync(join(session.cwd, "secret"), join(session.cwd, "alias"));
  symlinkSync(join(session.cwd, "elsewhere"), join(session.cwd, "src", "linked"));
  for (const name of ["secret/a.txt", "src/a.txt", "elsewhere/a.txt"])
    writeFileSync(join(session.cwd, name), "before");
});
afterEach(() => session.dispose());

const rule = (
  tool: string,
  decision: PermissionRule["decision"],
  key: string,
  pattern: string,
): PermissionRule => ({ tool, decision, argsPattern: { [key]: pattern } });

function startWith(...rules: PermissionRule[]) {
  session.write("user", { permissions: { rules } });
  return session.startRun();
}

/** Ways to write one file of the refused directory. */
const spellings = (name: string) => [
  `secret/${name}`,
  `./secret//${name}`,
  `src/../secret/${name}`,
  `alias/${name}`,
  join(session.cwd, "secret", name),
  `${session.cwd}/src/../secret/${name}`,
  join(session.cwd, "alias", name),
  ...(foldsCase ? [`SECRET/${name}`] : []),
];

describe("a refused directory, however the file in it is written", () => {
  // The directory as the user may have written it in the rule.
  const patterns = () => [
    `${session.cwd}/secret/`,
    `^${session.cwd}/secret/`,
    `${session.cwd}/alias/`,
    `^${session.cwd}/alias/.*\\.txt$`,
    "secret/",
    "^secret/",
  ];

  test.each([
    ["Write", { content: "after" }],
    ["Edit", { old_string: "before", new_string: "after" }],
    ["Read", {}],
  ])("%s", async (tool, rest) => {
    for (const pattern of patterns()) {
      const call = startWith(rule(tool, "deny", "file_path", pattern));
      for (const file_path of spellings("a.txt")) {
        const result = await call(tool, { file_path, ...rest });
        expect(result.error, `${pattern} on ${file_path}`).toBe(`${refused} ${tool}`);
      }
    }
    expect(session.asked).toHaveLength(0);
  });

  test("a file that does not exist yet", async () => {
    const call = startWith(rule("*", "deny", "file_path", `${session.cwd}/secret/`));
    for (const file_path of spellings("sub/new.txt"))
      expect((await call("Write", { file_path, content: "x" })).error, file_path).toBe(
        `${refused} Write`,
      );
    expect(existsSync(join(session.cwd, "secret/sub"))).toBe(false);
  });

  test.each(["Grep", "Glob"])("%s started in it", async (tool) => {
    const call = startWith(rule(tool, "deny", "path", `${session.cwd}/secret/`));
    for (const path of ["secret", "secret/", "src/../secret", "alias"])
      expect((await call(tool, { pattern: "before", path })).error, path).toBe(
        `${refused} ${tool}`,
      );
    expect((await call(tool, { pattern: "before", path: "src" })).isError).toBeFalsy();
  });

  test("a rule that asks does so for every spelling", async () => {
    // Count prompts without tripping the repeated denial threshold.
    session.answerWith({ approved: true });
    const call = startWith(rule("Read", "ask", "file_path", `${session.cwd}/secret/`));
    for (const [index, file_path] of spellings("a.txt").entries()) {
      expect((await call("Read", { file_path })).isError, file_path).toBeFalsy();
      expect(session.asked, file_path).toHaveLength(index + 1);
    }
  });
});

describe("an allowed directory", () => {
  test("covers a file only by where it really is", async () => {
    const call = startWith(rule("Write", "allow", "file_path", `^${session.cwd}/src/`));
    const write = (file_path: string) => call("Write", { file_path, content: "after" });

    for (const inside of ["src/b.txt", "./src/deep/c.txt", `${session.cwd}/secret/../src/d.txt`])
      expect((await write(inside)).isError, inside).toBeFalsy();
    expect(session.asked).toHaveLength(0);

    for (const outside of [
      `${session.cwd}/src/../deploy.sh`,
      "src/../deploy.sh",
      `${session.cwd}/src/linked/b.txt`,
      "src/linked/b.txt",
    ])
      expect((await write(outside)).isError, outside).toBe(true);
    expect(session.asked).toHaveLength(4);
    expect(existsSync(join(session.cwd, "deploy.sh"))).toBe(false);
    expect(existsSync(join(session.cwd, "elsewhere/b.txt"))).toBe(false);
  });

  test("written relative to the project still counts", async () => {
    const call = startWith(rule("Write", "allow", "file_path", "^src/"));
    const write = (file_path: string) => call("Write", { file_path, content: "after" });
    expect((await write("src/b.txt")).isError).toBeFalsy();
    expect((await write(`${session.cwd}/src/c.txt`)).isError).toBeFalsy();
    expect(session.asked).toHaveLength(0);
    expect((await write("src/../deploy.sh")).isError).toBe(true);
    expect(session.asked).toHaveLength(1);
  });

  test.each(["session", "project"] as const)(
    "remembered for the %s from a prompt covers the directory on the card",
    async (scope) => {
      const call = session.startRun();
      const write = (file_path: string) => call("Write", { file_path, content: "after" });
      session.answerWith({ approved: true, always: true, scope, pathScope: "dir" });
      expect((await write("src/one.txt")).isError).toBeFalsy();
      expect(session.asked).toHaveLength(1);

      session.answerWith({ approved: false });
      for (const inside of ["src/two.txt", `${session.cwd}/src/deep/three.txt`])
        expect((await write(inside)).isError, inside).toBeFalsy();
      expect(session.asked).toHaveLength(1);
      for (const outside of [
        "src/../deploy.sh",
        `${session.cwd}/src/../deploy.sh`,
        "src/linked/b.txt",
      ])
        expect((await write(outside)).isError, outside).toBe(true);
      expect(session.asked).toHaveLength(4);
    },
  );

  test("remembered for a session whose prompts come from another program", async () => {
    let answer: ApprovalResult = {
      approved: true,
      always: true,
      scope: "session",
      pathScope: "dir",
    };
    let asked = 0;
    const { backend } = rememberSessionApprovals(
      {
        requestApproval: async () => {
          asked += 1;
          return answer;
        },
      },
      { sessionId: "external", cwd: session.cwd },
    );
    const write = async (file_path: string) =>
      (
        await backend.requestApproval({
          toolName: "Write",
          args: { file_path },
          description: "",
          riskLevel: "medium",
        })
      ).approved;
    expect(await write("src/one.txt")).toBe(true);
    answer = { approved: false };
    expect(await write("src/two.txt")).toBe(true);
    expect(await write(`${session.cwd}/src/two.txt`)).toBe(true);
    expect(asked).toBe(1);
    expect(await write("src/../deploy.sh")).toBe(false);
    expect(await write(`${session.cwd}/src/../deploy.sh`)).toBe(false);
    expect(await write("src/linked/b.txt")).toBe(false);
  });
});

test("patch moves and notebook writes are subject to the same real-path rules", () => {
  const deny = rule("*", "deny", "file_path", join(session.cwd, "secret") + "/");
  const allow = rule("ApplyPatch", "allow", "file_path", "^src/");
  const classifier = new PermissionClassifier([deny, allow], "default", undefined, undefined, session.cwd);
  const patch = (file: string) =>
    classifier.classify("ApplyPatch", {
      patch: ["*** Begin Patch", "*** Update File: src/a.txt", "*** Move to: " + file,
        "@@", "-before", "+after", "*** End Patch"].join("\n"),
    });
  expect(patch("src/b.txt")).toBe("allow");
  expect(patch("alias/b.txt")).toBe("deny");
  expect(patch("src/../secret/b.txt")).toBe("deny");
  expect(patch("src/linked/b.txt")).toBe("ask");
  expect(classifier.classify("NotebookEdit", { file_path: "alias/a.ipynb" })).toBe("deny");
});
