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
import type { ApprovalResult, PermissionMode, PermissionRule } from "../types.js";
import { ToolExecutor } from "./executor.js";
import {
  AutoApprovalBackend,
  InteractiveApprovalBackend,
  PermissionClassifier,
} from "./permission.js";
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
  writeFileSync(join(cwd, "src", "b.txt"), "b\n");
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

/**
 * A session that remembers its user's answers; once they run out, the user refuses.
 * `unresolved` was started before a restart, and nobody knows how it ended.
 */
function session(
  answers: ApprovalResult[],
  { mode = "default" as PermissionMode, unresolved = [] as string[] } = {},
) {
  const asked: string[] = [];
  const backend = new InteractiveApprovalBackend();
  backend.setPromptFn(async ({ args }) => {
    asked.push(String(args.command));
    return answers.shift() ?? { approved: false };
  });
  backend.setSessionContext("session", { cwd, onProjectRules: () => {} });
  const executor = new ToolExecutor(
    new ToolRegistry({ builtinTools: ["Bash"] }),
    new PermissionClassifier([], mode, backend),
    new HookRegistry(),
    unresolved.map((command) => ({ id: "earlier", toolName: "Bash", args: { command } })),
  );
  executor.setContext({ cwd, sessionId: "session" } as never);
  const run = (command: string) =>
    executor.executeSingle({ id: "call", toolName: "Bash", args: { command } });
  return { asked, run };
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
  ["output to a file", "cat package.json | head -1 > keep.txt"],
  ["more output for a file", "echo '# more' >>keep.txt && ls"],
  ["errors to a file", 'ls missing 2>"$PWD/keep.txt" || pwd'],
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
  "git diff {src,*}",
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
  "cat src/{a,b}.txt | tail -1",
  "cat src/a.txt src/{1..3}.txt | wc -l",
  "grep -v ^# package.json | grep -c ^",
  'grep -rn "rm -rf" src; echo "no shutdown: $?"',
  'echo "pid $$" $1 \\n {} {name} HEAD@{1} !x a^b',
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

describe("a rule about a command", () => {
  const SECRET = "TOKEN=not-a-real-one";
  const DENY: PermissionRule = {
    tool: "Bash",
    argsPattern: { command: "^cat\\s+\\.env$" },
    decision: "deny",
  };
  const ALLOW_ALL: PermissionRule = { tool: "Bash", decision: "allow" };

  beforeEach(() => {
    process.env.SHELL = "/bin/bash";
    writeFileSync(join(cwd, ".env"), SECRET);
  });

  test.each([
    "cat .env",
    "cat .env | head -20",
    "ls | cat .env",
    "pwd && cat .env",
    "ls; cat .env",
    "ls\ncat .env",
    "cat .env 2>/dev/null",
    "cat < .env",
    "cat .env # just a look",
    "cat   '.env'",
    'cat ".e"nv',
    'cat "${FILE:-.env}"',
    "LC_ALL=C cat .env",
    "list[0]=1 cat .env",
    "time -p cat .env",
    "exec -a name cat .env",
    "(cat .env)",
    "echo $(cat .env)",
    "if true; then cat .env; fi",
    "cat <<<text\ncat .env",
  ])("denies it wherever it stands in the line: %s", async (command) => {
    const { asked, result } = await run(command, "default", [DENY, ALLOW_ALL]);
    expect(asked).toBe(0);
    expect(result.error).toContain("Permission denied");
  });

  test.each(["git log | cat", "pwd; git log", "git log 2>/dev/null"])(
    "asks for it wherever it stands in the line: %s",
    async (command) => {
      const ask: PermissionRule = {
        ...DENY,
        argsPattern: { command: "^git log$" },
        decision: "ask",
      };
      expect((await run(command, "default", [ask])).asked).toBe(1);
      expect((await run(command, "default", [ask, ALLOW_ALL])).asked).toBe(1);
    },
  );

  test("a part that cannot be read is asked about, whatever a later rule allows", async () => {
    for (const command of [
      "cat $'.env'",
      "cat {.env,'x y'}",
      'echo "$(cat .env)"',
      "program=cat; $program .env",
      "command time -o time.log cat .env",
      // A shell splits the value, and the program can come out of it.
      'line="cat .env "; $line=1',
      'line="time cat .env"; exec -a $line',
      'line="a cat .env"; exec -a $line b',
      "program=cat; ${program:-time} .env",
    ]) {
      expect([command, (await run(command, "default", [DENY, ALLOW_ALL])).asked]).toEqual([
        command,
        1,
      ]);
    }
    // Nothing to ask where no such rule exists, or an earlier one decides.
    const unreadable = "echo $'a'";
    expect((await run(unreadable, "default", [ALLOW_ALL])).asked).toBe(0);
    expect((await run(unreadable, "default", [ALLOW_ALL, DENY])).asked).toBe(0);
  });

  test("a list in braces is denied for what it stands for", async () => {
    for (const [pattern, command] of [
      ["^cat .*\\.env\\b", "cat {package.json,.env}"],
      ["^cat .*\\.env\\b", "cat ./{src,.{git,env}} | head"],
      ["^cat log\\.9 log\\.10$", "cat log.{9..10}"],
      ["^cat \\.env$", "cat {,.env}"],
    ]) {
      const rule: PermissionRule = { ...DENY, argsPattern: { command: pattern } };
      const { asked, result } = await run(command, "default", [rule, ALLOW_ALL]);
      expect([command, asked]).toEqual([command, 0]);
      expect(result.error).toContain("Permission denied");
    }
  });

  test("a file to write is recognized however it is written", async () => {
    const rule: PermissionRule = { ...DENY, argsPattern: { command: "^echo .* > \\.env$" } };
    for (const command of ["echo a > '.env'", "echo a>.env && ls", '>> ".env" echo "a"']) {
      const { asked, result } = await run(command, "default", [rule, ALLOW_ALL]);
      expect([command, asked]).toEqual([command, 0]);
      expect(result.error).toContain("Permission denied");
    }
  });

  test("other commands are not affected", async () => {
    for (const command of [
      "cat package.json | head -5",
      "ls -a && cat keep.txt # .env",
      "cat src/{a,b}.txt",
    ]) {
      const { asked, result } = await run(command, "default", [DENY]);
      expect([command, asked, result.error]).toEqual([command, 0, undefined]);
    }
    for (const command of [
      "[ -f package.json ] && cat $HOME/missing",
      'A="$HOME a" B=$HOME/*.txt ls src',
      "mkdir -p out/{a,b} && touch out/{a,b}/{1..3}.txt",
      "find src -name '*.txt' -exec wc -l {} +",
      "find src -name '*.txt' -exec wc -l {} \\;",
      "ls src > out.log 2>&1",
      'ls src missing >>"$PWD/out.log" 2>errors.log; ls &> out.log',
      "printf '%s' $$ $1 \\n ^a !b :!c {d} {{.e}}",
    ]) {
      const { asked } = await run(command, "default", [DENY, ALLOW_ALL]);
      expect([command, asked]).toEqual([command, 0]);
    }
    expect(readFileSync(join(cwd, "out.log"), "utf8")).toContain("src");
  });

  test("an allowed command is the one that runs, not one a comment mentions", async () => {
    const allow: PermissionRule = {
      tool: "Bash",
      argsPattern: { command: "touch new.txt" },
      decision: "allow",
    };
    expect((await run("touch new.txt # as agreed", "default", [allow])).asked).toBe(0);
    expect((await run("rm keep.txt # touch new.txt", "default", [allow])).asked).toBe(1);
    expect(kept()).toBe(true);
  });

  test("a denial for the session holds in a longer line", async () => {
    const user = session([{ approved: false, always: true, scope: "session" }]);
    await user.run("rm keep.txt 2>/dev/null");
    await user.run("ls && rm keep.txt");
    expect(user.asked).toEqual(["rm keep.txt 2>/dev/null"]);
    expect(kept()).toBe(true);
  });

  test("refusing a line of several commands does not refuse each of them", async () => {
    const user = session([{ approved: false, always: true, scope: "session" }]);
    await user.run("cd src && rm a.txt");
    await user.run("cd src && rm a.txt");
    await user.run("cd src && touch b.txt");
    expect(user.asked).toEqual(["cd src && rm a.txt", "cd src && touch b.txt"]);
  });
});

describe("always allow", () => {
  const FOR_SESSION: ApprovalResult = { approved: true, always: true, scope: "session" };

  beforeEach(() => {
    process.env.SHELL = "/bin/bash";
    writeFileSync(join(cwd, "build.log"), "");
    writeFileSync(join(cwd, "other.log"), "");
  });

  test.each([
    [
      "rm build.log",
      "rm -f other.log",
      [
        "rm -rf src",
        "rm -fr src",
        "rm -r src",
        "rm src -R",
        "rm --recursive src",
        "rm {-rf,src}",
        "rm ${FLAGS:--rf} src",
      ],
    ],
    [
      "git commit -m a",
      "git add .",
      [
        "git push --force",
        "git push -uf origin main",
        "git push origin +main",
        "git push origin --delete old",
        "git ${ACTION:-push} --force",
        "git reset --hard",
        "git -C . reset --hard HEAD~1",
        "git clean -xdf",
      ],
    ],
  ])("covers the same program, except what destroys: %s", async (allowed, alike, destructive) => {
    const user = session([FOR_SESSION]);
    await user.run(allowed);
    await user.run(alike);
    expect(user.asked).toEqual([allowed]);
    for (const command of destructive) {
      const user = session([FOR_SESSION]);
      await user.run(allowed);
      expect((await user.run(command)).isError).toBe(true);
      expect(user.asked).toEqual([allowed, command]);
    }
    expect(existsSync(join(cwd, "src", "a.txt"))).toBe(true);
  });

  // Where every command asks. Names, messages and lists can look like shell syntax
  // or like danger and be neither.
  test.each([
    "mkdir -p out/{a,b/{c,d}}",
    "cp package.json{,.bak}",
    "find src -name '*.txt' -exec wc -l {} +",
    "touch {name}.txt 'a b' :!c ^d {{.e}}",
    "git status -- src/{a,b}",
    "git commit -m 'fix: graceful shutdown'",
    "git commit -m 'docs: explain rm -rf'",
    "touch src/shutdown.test.ts",
    "cat src/shutdown.ts",
    "# let's see\ntouch b",
    "LC_ALL=C touch b",
    'A=$HOME "$PWD/missing" a',
  ])("the same command is not asked about again: %s", async (command) => {
    const user = session([FOR_SESSION], { mode: "acceptEdits" });
    await user.run(command);
    await user.run(command);
    expect(user.asked).toEqual([command]);
  });

  test.each([
    ["LC_ALL=C touch b", "LC_ALL=C touch c", "LC_ALL=C rm keep.txt"],
    ["A='1 2'  B=3 touch b", "A='1 2'  B=3 touch c", "A='1 2'  B=3 rm keep.txt"],
    ["time -p touch b", "time -p touch c", "time -p rm keep.txt"],
    ["exec -a name touch b", "exec -a name touch c", "exec -a name rm keep.txt"],
    ["# let's see\ntouch b", "touch c", "rm keep.txt"],
  ])("covers the program, not what is written before it: %s", async (allowed, alike, other) => {
    for (const scope of ["session", "project"] as const) {
      const user = session([{ ...FOR_SESSION, scope }]);
      await user.run(allowed);
      await user.run(alike);
      expect([scope, user.asked]).toEqual([scope, [allowed]]);
      expect((await user.run(other)).isError).toBe(true);
      expect([scope, user.asked]).toEqual([scope, [allowed, other]]);
    }
    const saved = readFileSync(join(cwd, ".code-shell", "settings.local.json"), "utf8");
    const { rules } = JSON.parse(saved).permissions;
    expect((await run(alike, "default", rules)).asked).toBe(0);
    expect((await run(other, "default", rules)).asked).toBe(1);
    expect(kept()).toBe(true);
  });

  // `-o` takes a file here, and other options may take a value too.
  test("covers nothing when it is not certain which word is the program", async () => {
    const lines = ["touch b", "rm keep.txt"].map((line) => `command time -o time.log ${line}`);
    const user = session([FOR_SESSION]);
    for (const line of lines) await user.run(line);
    expect(user.asked).toEqual(lines);
    expect(kept()).toBe(true);
  });

  test("a rule saved by an earlier version for the words before a program covers none", async () => {
    const saved = (head: string): PermissionRule => ({
      tool: "Bash",
      argsPattern: { command: `^${head}(\\s|$)` },
      decision: "allow",
      reason: `Allowed via permission prompt: ${head}`,
    });
    expect((await run("LC_ALL=C rm keep.txt", "default", [saved("LC_ALL=C")])).asked).toBe(1);
    expect((await run("time rm keep.txt", "default", [saved("time")])).asked).toBe(1);
    expect((await run("touch b", "default", [saved("touch")])).asked).toBe(0);
    expect(kept()).toBe(true);
  });

  test("a refusal for the session is about the program as well", async () => {
    const user = session([{ approved: false, always: true, scope: "session" }]);
    await user.run("LC_ALL=C 'rm' keep.txt");
    await user.run("rm keep.txt");
    await user.run("LC_ALL=C touch b");
    expect(user.asked).toEqual(["LC_ALL=C 'rm' keep.txt", "LC_ALL=C touch b"]);
    expect(kept()).toBe(true);
  });

  test("has the same limit in the rule it saves for the project", async () => {
    await session([{ ...FOR_SESSION, scope: "project" }]).run("rm build.log");
    const saved = readFileSync(join(cwd, ".code-shell", "settings.local.json"), "utf8");
    const { rules } = JSON.parse(saved).permissions;
    expect((await run("rm other.log", "default", rules)).asked).toBe(0);
    expect((await run("rm -rf src", "default", rules)).asked).toBe(1);
  });

  test("does not answer for a command whose earlier outcome is unknown", async () => {
    const user = session([FOR_SESSION], { unresolved: ["rm other.log"] });
    await user.run("rm build.log");
    await user.run("rm other.log");
    expect(user.asked).toEqual(["rm build.log", "rm other.log"]);
  });

  test("a rule the user wrote has no such limit", async () => {
    const own: PermissionRule = {
      tool: "Bash",
      argsPattern: { command: "^rm(\\s|$)" },
      decision: "allow",
    };
    expect((await run("rm -rf src", "default", [own])).asked).toBe(0);
    expect(existsSync(join(cwd, "src"))).toBe(false);
  });
});

describe("auto mode", () => {
  const about = (command: string, decision: "ask" | "deny"): PermissionRule => ({
    tool: "Bash",
    argsPattern: { command },
    decision,
  });

  beforeEach(() => {
    process.env.SHELL = "/bin/bash";
  });

  /** Auto mode with, or without, a user who can be asked. */
  async function runAuto(command: string, rules: PermissionRule[], answers?: ApprovalResult[]) {
    const asked: string[] = [];
    const user = new InteractiveApprovalBackend();
    user.setPromptFn(async ({ args }) => {
      asked.push(String(args.command));
      return answers!.shift() ?? { approved: false };
    });
    const permission = new PermissionClassifier(
      rules,
      "auto",
      new AutoApprovalBackend(answers && user),
    );
    const executor = new ToolExecutor(
      new ToolRegistry({ builtinTools: ["Bash"] }),
      permission,
      new HookRegistry(),
    );
    executor.setContext({ cwd, sessionId: "session" } as never);
    const call = { id: "call", toolName: "Bash", args: { command } };
    const first = await executor.executeSingle(call);
    return {
      asked, first, again: (next = command) =>
        executor.executeSingle({ ...call, args: { command: next } }),
    };
  }

  // Each would run without a question if there were no such rule.
  test.each([
    ["touch new.txt", about("^touch new", "ask")],
    ["pwd && touch new.txt", about("^touch new", "ask")],
    ["touch {old,new}.txt", about("^touch .*new\\.txt", "ask")],
    ["cat package.json | head -1 && touch new.txt", about("^cat package", "ask")],
    ["touch {old,'new'}.txt", about("^touch .*new\\.txt", "deny")],
  ])("leaves what a rule asks about to the user: %s", async (command, rule) => {
    const made = () => existsSync(join(cwd, "new.txt"));
    // A rule about the whole tool after it changes nothing.
    for (const rules of [[rule], [rule, { tool: "Bash", decision: "ask" as const }]]) {
      const refused = await runAuto(command, rules, []);
      expect([refused.asked, refused.first.isError, made()]).toEqual([[command], true, false]);
    }
    const nobody = await runAuto(command, [rule]);
    expect([nobody.asked, nobody.first.isError, made()]).toEqual([[], true, false]);

    const approved = await runAuto(
      command,
      [rule],
      [{ approved: true, always: true, scope: "session" }],
    );
    expect([approved.asked, made()]).toEqual([[command], true]);
  });

  test("remembers the answer of the user to what a rule asks about", async () => {
    const rule = about("^touch new", "ask");
    const { asked, again } = await runAuto(
      "touch new.txt",
      [rule],
      [{ approved: true, always: true, scope: "session" }],
    );
    expect((await again()).isError).toBeFalsy();
    expect(asked).toEqual(["touch new.txt"]);
    expect((await again("touch new-other.txt")).isError).toBe(true);
    expect(asked).toEqual(["touch new.txt", "touch new-other.txt"]);
  });

  test("auto approval of a tool-wide question is limited to read-only commands", async () => {
    const rule: PermissionRule = { tool: "Bash", decision: "ask" };
    for (const command of ["touch new.txt", "mkdir -p out/{a,b}", "cat src/{a,b}.txt"]) {
      const { asked, first } = await runAuto(command, [rule, about("^git push", "deny")], []);
      if (command.startsWith("cat")) {
        expect([asked, first.error]).toEqual([[], undefined]);
      } else {
        expect(asked).toEqual([command]);
        expect(first.isError).toBe(true);
      }
    }
  });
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

// To bash `&>` is one operator. Plain sh ends the command there, in the background,
// and runs what follows the file as another.
test.skipIf(!existsSync("/bin/dash"))("asks when plain sh reads a second command", async () => {
  process.env.SHELL = "/bin/dash";
  const command = "ls &>/dev/null rm keep.txt";
  expect((await run(command, "default")).asked).toBe(1);
  expect((await run(command, "plan")).asked).toBe(0);
  expect(kept()).toBe(true);
  expect(await run("ls src &>/dev/null; pwd", "default")).toMatchObject({ asked: 0 });
  await run(command, "bypassPermissions");
  expect(kept()).toBe(false);
});
