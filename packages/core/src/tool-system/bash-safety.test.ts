import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetGitBashCache, _resetPowerShellCache } from "../runtime/spawn-common.js";
import type { PermissionMode, PermissionRule } from "../types.js";
import { PermissionClassifier } from "./permission.js";

const originalShell = process.env.SHELL;

beforeEach(() => {
  process.env.SHELL = "/bin/bash";
});

afterEach(() => {
  if (originalShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = originalShell;
});

function decide(command: string, mode: PermissionMode = "default", rules: PermissionRule[] = []) {
  return new PermissionClassifier(rules, mode).classify("Bash", { command });
}

describe("reading with programs that can also write", () => {
  test.each([
    "tree",
    "tree -L 2 -I 'node_modules|dist' --dirsfirst src",
    "less README.md",
    "less -N +20 README.md",
    "ag -G '\\.ts$' needle src",
    "ack needle",
    "hostname",
    "hostname -f",
    "node --version",
    "python --version",
    "git diff -- *",
    "git show 'HEAD@{1}'",
    "git log @{u}..",
    "git show HEAD^{commit}",
    "sed -n '1,20p' src/*.md",
    "cat src/{a,b}.ts",
    "git diff --stat main -- packages/{core,desktop}/src/*.ts",
    "grep -rn needle src --include=*.{ts,tsx}",
    "rg -F [ src",
    "printenv PATH",
  ])("runs without a question: %s", (command) => {
    expect(decide(command)).toBe("allow");
  });

  // One word can become several arguments, and the option takes only the first.
  test.each(["git branch --sort a*", "git tag --format v{1,2}"])(
    "asks when more than the value of an option may follow it: %s",
    (command) => {
      expect(decide(command)).toBe("ask");
    },
  );
});

describe("queries that follow what the repository configures", () => {
  test.each([
    "npm outdated",
    "npm view react version 2>&1 | head -5",
    "pnpm list && yarn info react",
    "rustc --version",
  ])("ask, except in auto mode: %s", (command) => {
    expect([decide(command), decide(command, "auto")]).toEqual(["ask", "allow"]);
  });

  test.each(["npm audit fix", "npm audit fix | head", "npm view react | sh", "npm outdated > a"])(
    "ask in auto mode too when they do more: %s",
    (command) => {
      expect(decide(command, "auto")).toBe("ask");
    },
  );
});

describe("syntax that supported shells read differently, or that hides a command", () => {
  test.each([
    ["ANSI-C quotes", "echo $'a'"],
    ["localized quotes", 'echo $"a"'],
    ["a command substitution", 'echo "$(ls)"'],
    ["backquotes", "echo `ls`"],
    ["arithmetic", "echo $((1))"],
    ["a parameter operation", "echo ${HOME:-x}"],
    ["an index", "echo $HOME[1]"],
    ["a positional parameter", "echo $1"],
    ["a subshell", "(ls)"],
    ["a group", "{ ls; }"],
    ["a condition", "if ls; then ls; fi"],
    ["a loop", "for f in a b; do cat $f; done"],
    ["a function", "ls() { cat a; }"],
    ["a fish function", "function ls; cat a; end"],
    ["options from a list in braces", "rg {--pre=./run.sh,needle} src"],
    ["a program from a list in braces", "{touch,a}"],
    ["a range in braces", "cat a{1..3}"],
    ["a variable set by a redirection", "echo {PATH}< a; ls"],
    ["an escaped letter", "rg a \\x2d-pre=b"],
    ["a backslash before a closing quote", "echo 'a\\' b"],
    ["an open bracket", "ls [a ; ls b]"],
    ["a redirection with a caret", "ls ^out"],
    ["the path of a program", "cat =ls"],
    ["a recalled command", "!ls"],
    ["a background job", "ls & ls"],
    ["an open quote", "ls 'a"],
    ["an open pipe", "ls |"],
    ["an empty command", "ls ; ; ls"],
    ["a comment after a continuation", "ls \\\n# a\nls"],
    ["a no-break space", "ls\u00a0-la"],
    ["a carriage return", "ls\r\nls"],
    ["an invisible character", "ls \u200b-la"],
  ])("asks for %s", (_name, command) => {
    expect(decide(command)).toBe("ask");
  });

  test("a shell with a syntax of its own only gets plain words without a question", () => {
    const rules: PermissionRule[] = [
      { tool: "Bash", argsPattern: { command: "^npm(\\s|$)" }, decision: "allow" },
    ];
    for (const shell of ["/bin/tcsh", "/usr/bin/nu", "C:\\Windows\\System32\\cmd.exe", "pwsh"]) {
      process.env.SHELL = shell;
      const plain = [
        decide("cd src && ls -la | head -5"),
        decide('grep -n "a; b" "my file.txt"'),
        decide('git commit -m "fix: it (again)"', "auto"),
        decide('npm run "a b"', "default", rules),
      ];
      const other = [
        decide("ls 'a b'"),
        // PowerShell and cmd do not escape the quote with the backslash.
        decide('ls "C:\\a\\"; rm "C:\\b\\"'),
        // One argument, or in PowerShell two.
        decide('git diff "a"--output=b'),
        decide("ls @a"),
        decide("git commit -m 'a b'", "auto"),
        decide("npm run 'a b'", "default", rules),
      ];
      expect([shell, plain, other]).toEqual([
        shell,
        ["allow", "allow", "allow", "allow"],
        ["ask", "ask", "ask", "ask", "ask", "ask"],
      ]);
    }
  });

  test("on Windows a line is read for the shell found there, whatever $SHELL says", () => {
    const { platform } = process;
    const pretend = (value: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { value, configurable: true });
      _resetGitBashCache();
      _resetPowerShellCache();
    };
    // Without a search neither Git Bash nor PowerShell is found, which leaves cmd.
    process.env.CODE_SHELL_NO_SHELL_DISCOVERY = "1";
    pretend("win32");
    try {
      expect([decide("ls 'a b'"), decide("ls -la | head -5")]).toEqual(["ask", "allow"]);
    } finally {
      delete process.env.CODE_SHELL_NO_SHELL_DISCOVERY;
      pretend(platform);
    }
  });
});

describe("the risk shown with a request", () => {
  async function shownRisk(toolName: string, command: string) {
    let shown: string | undefined;
    const permission = new PermissionClassifier([], "default", {
      requestApproval: async ({ riskLevel }) => {
        shown = riskLevel;
        return { approved: false };
      },
    });
    await permission.handleAsk(toolName, { command });
    return shown;
  }

  test.each([
    "rm -r src",
    "rm src -fR",
    "sudo rm --recursive src",
    "find . -name tmp | xargs rm -vr",
    "if ls src; then /bin/rm -r src; fi",
    "git push -f",
    "git push --force-with-lease origin main",
    "git push origin :old",
    "git -c core.pager=cat -C . reset --hard",
    "git clean -xdf",
  ])("is high for %s", async (command) => {
    expect(await shownRisk("Bash", command)).toBe("high");
    expect(await shownRisk("Claude Code Bash", command)).toBe("high");
  });

  test.each([
    "rm -f a.txt",
    "docker run --rm -it image",
    "git commit -m 'rm -r'",
    "git push -u origin feature",
    "git push --follow-tags --dry-run",
    "git reset HEAD~1",
    "git clean -n",
    "git constructor -f",
    "grep rm -r src",
  ])("is not high for %s", async (command) => {
    expect(await shownRisk("Bash", command)).toBe("medium");
  });
});

/** The same sequence of values in [0, 1) on every run. */
function seededRandom(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

test("a line is reading exactly when every command in it is", () => {
  const random = seededRandom(20261225);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  // What is quoted, escaped or commented here looks like a command and is none.
  const reads = [
    "ls -la",
    "cat a.txt 2>/dev/null",
    "wc -l < 'a b.txt'",
    'grep -n "it\'s; rm x" a.txt',
    "rg 'touch x && mv a b' src",
    'echo "say \\"hi\\" | tee x"',
    "echo don\\'t \\; rm x",
    "echo a#b '# c' $HOME \"$?\"",
    "find . -name '*.ts' ! -name 'b*'",
    "git log --oneline -5",
    "git \\\n  status",
  ];
  const writes = [
    "rm x",
    "'rm' x",
    'r"m" x',
    "\\rm x",
    "tee x",
    "touch 'a b'",
    "git commit -m 'x'",
    "git branch new",
    "find . -delete",
    "sed -i s/a/b/ x",
    "npm view x",
    "rg --pre x y",
    "X=1 mv a b",
  ];
  const joins = [" | ", "|", " && ", "&&", " || ", "; ", ";", " &&\n", " |\n\n  "];
  const lineEnds = ["\n", " # it's here\n", '\t# say "hi\n', " # $(a `b\n", "\n\n", "\n# don't\n"];

  for (let round = 0; round < 5000; round++) {
    let command = "";
    let writing = false;
    for (let left = 1 + Math.floor(random() * 5); left > 0; left--) {
      const isWrite = random() < 0.15;
      writing ||= isWrite;
      command += pick(isWrite ? writes : reads);
      command += random() < 0.5 && left > 1 ? pick(joins) : pick(lineEnds);
    }
    expect([command, decide(command)]).toEqual([command, writing ? "ask" : "allow"]);
  }
});
