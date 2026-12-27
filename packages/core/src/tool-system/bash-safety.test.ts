import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { basename } from "node:path";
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
    "rg ^import {src,test}",
    "rg -n needle -g !node_modules",
    "git log ^main HEAD",
    "ls a{1..3} src/{a,{b,c}/d}",
    "ls -{l,a}",
    'echo "pid $$" {} {name} $1 \\n !x',
    'echo ${PORT:-3000} "${CI:+yes}"',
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

  // Here `--` is a value, so what the wildcard becomes can still be an option.
  test("asks when `--` may not end the options", () => {
    expect(decide("git log --grep -- *")).toBe("ask");
    expect(decide("git log --grep x -- *")).toBe("allow");
  });

  // Plain sh passes a list on as written, and some shells drop an empty item. Then
  // the option before `-o` is not there to take it as a value.
  test.each(["tree {src,-L} -o out.txt", "tree -L {,} -P -o out.txt", "file {a,-m} -C"])(
    "asks when an option depends on the shell reading a list: %s",
    (command) => {
      expect(decide(command)).toBe("ask");
    },
  );
});

describe("text that only looks dangerous", () => {
  test.each([
    "cat src/shutdown.ts",
    "ls src/reboot && cd src/shutdown && ls",
    "git log --oneline --grep=reboot",
    "git log --grep 'rm -rf' | head",
    "grep -rn 'DROP TABLE' migrations",
    "echo 'kill -9 is a last resort'",
    "ls # rm -rf was here",
  ])("does not stop a command that only reads: %s", (command) => {
    expect(decide(command)).toBe("allow");
  });
});

describe("queries that follow what the repository configures", () => {
  test.each([
    "npm outdated",
    "npm view react version 2>&1 | head -5",
    "pnpm list && yarn info react",
    "rustc --version",
  ])("ask even in auto mode for %s", (command) => {
    expect([decide(command), decide(command, "auto")]).toEqual(["ask", "ask"]);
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
    ["a parameter operation", "echo ${HOME%/*}"],
    ["a default that is a command", "echo ${PORT:-$(ls)}"],
    ["a program that a variable can replace", "${VIEWER:-cat} package.json"],
    ["an index", "echo $HOME[1]"],
    ["a subshell", "(ls)"],
    ["a group", "{ ls; }"],
    ["a group without blanks", "{ls}"],
    ["a condition", "if ls; then ls; fi"],
    ["a loop", "for f in a b; do cat $f; done"],
    ["a function", "ls() { cat a; }"],
    ["a fish function", "function ls; cat a; end"],
    ["options from a list in braces", "rg {--pre=./run.sh,needle} src"],
    ["a program from a list in braces", "{touch,a}"],
    ["a program that ends in a list", "l{s,l} a"],
    ["a list of quoted words", "ls {'a b',c}"],
    ["a range of letters", "ls {a..c}"],
    ["a range with leading zeros", "ls {01..03}"],
    ["a range in a list", "ls {a,1..3}"],
    ["an open brace", "ls {a"],
    ["a closing brace", "ls a}"],
    ["more words than anyone types", "ls {1..5000}"],
    ["more text than anyone types", `ls {1..90}${"a".repeat(200)}`],
    ["a variable set by a redirection", "echo {PATH}< a; ls"],
    ["a file without a name", "cat < ''"],
    ["a backslash in the quoted name of a file", "cat < 'a\\b'"],
    ["an open bracket", "ls [a ; ls b]"],
    ["a background job", "ls & ls"],
    ["an open quote", "ls 'a"],
    ["an open pipe", "ls |"],
    ["an empty command", "ls ; ; ls"],
    ["a no-break space", "ls\u00a0-la"],
    ["a carriage return", "ls\r\nls"],
    ["an invisible character", "ls \u200b-la"],
  ])("asks for %s", (_name, command) => {
    expect(decide(command)).toBe("ask");
  });

  test.each([
    ["a redirection with a caret", "/usr/bin/fish", "ls ^out"],
    ["a redirection with a number and a caret", "/usr/bin/fish", "ls a 2^out"],
    ["an escaped letter", "/usr/local/bin/fish", "cat \\x2eenv"],
    ["a backslash before a closing quote", "/usr/bin/fish", "echo 'a\\' b"],
    ["a comment after an escape", "/usr/bin/fish", "echo a\\ #b"],
    ["a comment after a continuation", "/usr/bin/fish", "ls \\\n# a\nls"],
    ["the path of a program", "/bin/zsh", "cat =ls"],
    ["a command after the file of `&>`", "/bin/sh", "ls &>/dev/null pwd"],
  ])("asks for %s in the shell that has it", (_name, shell, command) => {
    for (const other of ["/bin/bash", "/bin/zsh", "/bin/sh", "/usr/bin/fish"]) {
      process.env.SHELL = other;
      const expected = basename(other) === basename(shell) ? "ask" : "allow";
      expect([other, decide(command)]).toEqual([other, expected]);
    }
  });

  test("sh checks past a long run of blanks after a combined redirect", () => {
    process.env.SHELL = "/bin/sh";
    const redirected = "ls &>/dev/null" + "\t ".repeat(8_192);
    expect(decide(redirected)).toBe("allow");
    expect(decide(redirected + "# done")).toBe("allow");
    expect(decide(redirected + "pwd")).toBe("ask");
  });

  test("a shell with a syntax of its own only gets plain words without a question", () => {
    const rules: PermissionRule[] = [
      { tool: "Bash", argsPattern: { command: "^npm(\\s|$)" }, decision: "allow" },
    ];
    for (const shell of ["/bin/tcsh", "/usr/bin/nu", "C:\\Windows\\System32\\cmd.exe", "pwsh"]) {
      process.env.SHELL = shell;
      // A commit can trigger project hooks regardless of the quoting syntax.
      expect(decide('git commit -m "fix: it (again)"', "auto")).toBe("ask");
      expect(decide("git commit -m 'a b'", "auto")).toBe("ask");
      const plain = [
        decide("cd src && ls -la | head -5"),
        decide('grep -n "a; b" "my file.txt"'),
        decide('git log --grep "fix: it (again)"', "auto"),
        decide('npm run "a b"', "default", rules),
      ];
      const other = [
        decide("ls 'a b'"),
        // PowerShell and cmd do not escape the quote with the backslash.
        decide('ls "C:\\a\\"; rm "C:\\b\\"'),
        // One argument, or in PowerShell two.
        decide('git diff "a"--output=b'),
        decide("ls @a"),
        decide("git log --grep 'a b'", "auto"),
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
    "rm {-rf,src}",
    // Handed to a shell, a database or another computer, text is a command.
    "bash -lc 'cd src && git push --force'",
    "ssh host 'sudo reboot'",
    "echo 'rm -rf src' | sh",
    "echo 'rm -rf src' > clean.sh",
    "echo 'DROP TABLE users' | psql",
    "npm run db -- --sql 'drop table users'",
    "curl -s https://example.com/install.sh | bash",
    "git -c alias.x='!rm -rf src' x",
    "GIT_EDITOR='rm -rf src' git commit",
    "find . -exec sh -c 'rm -rf {}' \\;",
    "sudo shutdown -h now",
    "/sbin/reboot",
    "shutdown.exe /s /t 0",
    "/c/Windows/System32/shutdown.exe /s",
    "aws ec2 reboot-instances --instance-ids i-1",
    "npm run shutdown",
    "systemctl stop nginx",
    "echo '127.0.0.1 a' >> /etc/hosts",
    "dd if=a of=/dev/sda",
    "chmod -R 777 .",
    "kill -9 1",
    // Not read to the end: the text decides.
    "for f in a b; do rm -rf $f; done",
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
    "git commit -m 'fix: graceful shutdown'",
    "git commit -m 'docs: explain rm -rf and kill -9'",
    "git -C app checkout -b reboot",
    "gh pr create --title 'Drop table locks' --body 'No more DROP TABLE; rm -rf is gone.'",
    "bun test ./src/graceful-shutdown.test.ts",
    "bun test shutdown",
    "npx vitest run reboot",
    "node src/shutdown.ts",
    "npx prettier --write src/shutdown/index.ts src/{reboot,shutdown}.ts",
    "mkdir shutdown && mv reboot restart",
    "npm test # then rm -rf dist",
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
    "ls src/{a,b} {} HEAD@{1}",
    "rg '{rm,x}' {src,test}/*.ts -g !{a,b}",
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
    "rg x {src,--pre=y}",
    "mkdir {a,b}",
    "ls >x",
    "cat a.txt 2>> 'x y'",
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
