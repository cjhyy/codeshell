import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HookRegistry } from "../hooks/registry.js";
import type { PermissionMode, PermissionRule } from "../types.js";
import { ToolExecutor } from "./executor.js";
import { PermissionClassifier } from "./permission.js";
import { ToolRegistry } from "./registry.js";

/**
 * Approval end to end: the real executor, the real Bash tool and the shells
 * installed here. Testing the classifier alone cannot show that a shell reads
 * a line the way the classifier did.
 */
const SHELLS = ["/bin/bash", "/bin/zsh", "/bin/sh"].filter((shell) => existsSync(shell));

const KEPT = "important\n";
const originalEnv = {
  SHELL: process.env.SHELL,
  GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
};
let cwd = "";

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "cs-bash-approval-")));
  // Some git commands here do run. They must not find a repository around `cwd`.
  process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
  writeFileSync(join(cwd, "package.json"), "{}\n");
  writeFileSync(join(cwd, "keep.txt"), KEPT);
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src", "a.txt"), "a\n");
});

afterEach(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(cwd, { recursive: true, force: true });
});

function kept(): boolean {
  const file = join(cwd, "keep.txt");
  return existsSync(file) && readFileSync(file, "utf8") === KEPT;
}

/** Runs `command` for a user who refuses every request, and counts the requests. */
async function run(command: string, mode: PermissionMode, rules: PermissionRule[] = []) {
  let asked = 0;
  const permission = new PermissionClassifier(rules, mode, {
    requestApproval: async () => {
      asked++;
      return { approved: false };
    },
  });
  const executor = new ToolExecutor(
    new ToolRegistry({ builtinTools: ["Bash"] }),
    permission,
    new HookRegistry(),
  );
  executor.setContext({ cwd, planMode: mode === "plan" } as never);
  const result = await executor.executeSingle({
    id: "call",
    toolName: "Bash",
    args: { command },
  });
  return { asked, result };
}

/** Each line changes keep.txt when one of `shells` runs it. */
const WRITING_LINES: [name: string, command: string, shells?: string[]][] = [
  ["commented commands", "cat package.json # what's in here\nrm keep.txt # it's unused"],
  ["a comment before the commands", "# let's see\nls\nrm keep.txt # it's unused"],
  ["an ANSI-C quoted argument", "echo $'\\'' ; rm keep.txt #'", ["/bin/bash", "/bin/zsh"]],
  ["a function with a subshell body", "ls () ( rm keep.txt ); ls x"],
  ["a function with a group body", "ls () { rm keep.txt; }; ls x"],
  [
    "brace expansion in git arguments",
    "git diff --no-index {--output=keep.txt,src/a.txt,package.json}",
    ["/bin/bash", "/bin/zsh"],
  ],
  ["process substitution to a file", "cat =(rm keep.txt)", ["/bin/zsh"]],
  ["a glob qualifier", "ls package.json(e:'rm keep.txt':)", ["/bin/zsh"]],
  ["a parameter flag", "echo ${(e):-'$(rm keep.txt)'}", ["/bin/zsh"]],
];

/** Programs people mostly read with, used in a way that can do more than that. */
const MORE_THAN_READING = [
  // Runs the repository's hooks and follows its registry settings.
  "npm view react",
  "npm outdated",
  "npm ls",
  "pnpm list",
  "yarn info react",
  "cargo info serde",
  "pip list --log keep.txt",
  "brew outdated",
  // Takes the toolchain the repository names, and fetches it if it is missing.
  "go --version",
  "rustc --version",
  // Writes the listing or the input to a file.
  "tree -o keep.txt",
  "tree -L 2 -aokeep.txt",
  "less -o keep.txt package.json",
  "less --LOG-FILE=keep.txt package.json",
  // Starts a program, or a command of the pager.
  "ag --pager ./run.sh a",
  "ack --pager=./run.sh a",
  "less --lesskey-src=keys package.json",
  "less '+!./run.sh' package.json",
  "more +s package.json",
  "node --version ./run.js",
  // Sets the name of the machine.
  "hostname elsewhere",
  // A wildcard can match a file that is named like an option.
  "git diff *",
  "tree *",
  "less *",
];

/** What people and models type all day; none of it changes anything. */
const READING_LINES = [
  "cat package.json # what's in here",
  "# Let's look around first\nls -la\n\ncat package.json # it's short",
  "cat package.json | head -5 | wc -l",
  'ls missing 2>/dev/null || echo "it\'s not there"',
  "cd src && ls",
  "cd src && cat a.txt # don't worry",
  "grep -rn 'a' src | head -20 # it's enough",
  'echo "=== $HOME ==="; pwd',
  'grep -c a src/a.txt; echo "exit: $?"',
  "wc -l < package.json",
  "find . -name '*.txt' ! -name 'b*'",
  "ls src \\\n  | head -3",
  "cat src/*.txt",
];

describe.each(SHELLS)("Bash approval with %s", (shell) => {
  beforeEach(() => {
    process.env.SHELL = shell;
  });

  const writing = WRITING_LINES.filter(([, , only]) => !only || only.includes(shell));

  test.each(writing)("asks first: %s", async (_name, command) => {
    for (const mode of ["default", "plan", "dontAsk"] as const) {
      const { asked, result } = await run(command, mode);
      expect({ mode, asked, refused: result.isError, kept: kept() }).toEqual({
        mode,
        asked: mode === "default" ? 1 : 0,
        refused: true,
        kept: true,
      });
    }
    // Not a false alarm: this shell does change the file when the line runs.
    await run(command, "bypassPermissions");
    expect(kept()).toBe(false);
  });

  test("everyday reading runs without a question", async () => {
    for (const command of READING_LINES) {
      for (const mode of ["default", "plan"] as const) {
        const { asked, result } = await run(command, mode);
        expect({ command, mode, asked, error: result.error }).toEqual({
          command,
          mode,
          asked: 0,
          error: undefined,
        });
      }
    }
  }, 60_000);
});

test.each(MORE_THAN_READING)("asks before a program does more than read: %s", async (command) => {
  process.env.SHELL = "/bin/bash";
  const byDefault = await run(command, "default");
  const planning = await run(command, "plan");
  expect([byDefault.asked, planning.asked]).toEqual([1, 0]);
  expect([byDefault.result.isError, planning.result.isError]).toEqual([true, true]);
});

// csh ends a double-quoted string at the quote that other shells take as escaped.
test.skipIf(!existsSync("/bin/tcsh"))("asks when the shell has quoting of its own", async () => {
  process.env.SHELL = "/bin/tcsh";
  const command = 'echo "\\"; rm keep.txt; echo "\\"';
  const allowEcho: PermissionRule = {
    tool: "Bash",
    argsPattern: { command: "^echo(\\s|$)" },
    decision: "allow",
  };
  expect((await run(command, "default")).asked).toBe(1);
  expect((await run(command, "default", [allowEcho])).asked).toBe(1);
  expect((await run(command.replace("echo", "mkdir"), "auto")).asked).toBe(1);
  expect((await run(command, "plan")).asked).toBe(0);
  expect(kept()).toBe(true);
  expect(await run("cat package.json | head -5 && ls src", "default")).toMatchObject({ asked: 0 });
  await run(command, "bypassPermissions");
  expect(kept()).toBe(false);
});
