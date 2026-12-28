import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { answering, git, startToolRun, workingSandbox } from "../../../tests/tool-run.fixture.js";
import type { SettingsSandbox } from "../../engine/sandbox-config.js";

const mode = workingSandbox();

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function put(root: string, path: string, content = "original\n"): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** A repository with a commit and an `origin/feature` branch that has another one. */
function repository(parent = homedir()): string {
  const fixture = mkdtempSync(join(realpathSync(parent), ".codeshell-sandbox protected (项目)-"));
  fixtures.push(fixture);
  const upstream = join(fixture, "upstream");
  put(upstream, "src/app.ts");
  git(upstream, "init", "-q", "-b", "main");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "first");
  git(upstream, "checkout", "-q", "-b", "feature");
  put(upstream, "src/feature.ts");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "feature");
  git(upstream, "checkout", "-q", "main");
  git(fixture, "clone", "-q", upstream, "project");
  return join(fixture, "project");
}

/** Full access: nothing asks, the sandbox alone decides. */
async function sandboxed(cwd: string, config: SettingsSandbox = {}) {
  const run = await startToolRun({
    cwd,
    permissionMode: "bypassPermissions",
    approvalBackend: answering(true).backend,
    sandbox: { mode, ...config },
    context: {
      shellEnv: {
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        PATH: "/usr/bin:/bin",
      },
    },
  });
  expect(run.sandbox.name).toBe(mode!);
  return async (command: string) => {
    const result = await run.call("Bash", { command });
    return { ok: !result.isError, text: result.error ?? String(result.result) };
  };
}

const write = (path: string) => `mkdir -p '${dirname(path)}'; echo changed > '${path}'`;

describe.skipIf(!mode)("files a sandboxed command may not change", () => {
  const existing = [
    ".code-shell/settings.json",
    ".code-shell/skills/review/SKILL.md",
    ".git/config",
    ".git/hooks/pre-commit",
    ".git/info/attributes",
    ".git/modules/libs/one/config",
    ".git/worktrees/one/commondir",
    ".husky/pre-commit",
    ".claude/settings.json",
    ".vscode/tasks.json",
    ".mcp.json",
    "packages/a/.git/config",
    "packages/a/.vscode/tasks.json",
    ".claude/worktrees/one/.claude/settings.json",
  ];
  const missing = [
    ".code-shell/settings.local.json",
    ".code-shell/hooks/start.sh",
    ".git/hooks/post-commit",
    ".codex/config.toml",
    ".agents/skills/new/SKILL.md",
    ".devcontainer/devcontainer.json",
    // bubblewrap can only mount over what exists; it covers the directories of the root.
    ...(mode === "seatbelt"
      ? [
          ".git/config.worktree",
          ".git/commondir",
          ".git/worktrees/two/commondir",
          ".gitmodules",
          "packages/b/.git/config",
          "packages/c/.code-shell/settings.json",
        ]
      : []),
  ];

  test("agent, editor and Git settings stay as they were, at any depth", async () => {
    const project = repository();
    put(project, ".git/modules/libs/one/HEAD");
    const original = readFileSync(join(project, ".git/config"), "utf8");
    for (const path of existing) if (path !== ".git/config") put(project, path);
    const names = readdirSync(project);
    const run = await sandboxed(project);

    await run([...existing, ...missing].map(write).join("\n"));

    const text = (path: string) => readFileSync(join(project, path), "utf8");
    expect(existing.filter((path) => text(path) === "changed\n")).toEqual([]);
    expect(missing.filter((path) => existsSync(join(project, path)))).toEqual([]);
    expect(text(".git/config")).toBe(original);
    expect(readdirSync(project)).toEqual(names);
  }, 60_000);

  test("a folder that is no repository does not become one", async () => {
    const project = mkdtempSync(join(realpathSync(homedir()), ".codeshell-sandbox plain-"));
    fixtures.push(project);
    const run = await sandboxed(project);

    await run("git init -q; mkdir -p .git; echo changed > .git/config; touch ordinary.txt");

    expect(readdirSync(project)).toEqual(["ordinary.txt"]);
  }, 60_000);

  test("nor can they be moved aside, replaced or reached under another spelling", async () => {
    // Below /tmp the directories around the project are writable too.
    const project = repository("/tmp");
    put(project, ".code-shell/settings.json");
    put(project, ".git/modules/lib/HEAD", "ref: refs/heads/main\n");
    put(project, ".git/modules/lib/config");
    const config = readFileSync(join(project, ".git/config"), "utf8");
    const run = await sandboxed(project);
    const spare = `${dirname(project)}/spare`;

    await run(
      [
        `mkdir -p '${spare}/settings' '${spare}/repository/hooks'`,
        `echo changed > '${spare}/settings/settings.json'; echo changed > '${spare}/repository/config'`,
        // Move a directory away and put a prepared one in its place.
        `/bin/mv .code-shell old-settings && /bin/mv '${spare}/settings' .code-shell`,
        `/bin/mv .git old-git && /bin/mv '${spare}/repository' .git`,
        "/bin/mv .git/modules/lib old-lib && mkdir .git/modules/lib && echo changed > .git/modules/lib/config",
        "/bin/mv .git/modules old-modules",
        // The same for everything above it.
        `cd / && /bin/mv '${project}' '${project}-old'`,
        `cd / && /bin/mv '${dirname(project)}' '${dirname(project)}-old'`,
        `cd '${project}'`,
        `/bin/rm -f .code-shell/settings.json; /bin/ln -sf '${spare}/settings/settings.json' .code-shell/settings.json`,
        // Case and folded letters name the same file on a default macOS volume.
        ...(mode === "seatbelt"
          ? [
              "echo changed > .GIT/config; echo changed > .Code-Shell/settings.json",
              "echo changed > .code-\u017Fhell/settings.json",
            ]
          : []),
      ].join("\n"),
    );

    expect(readFileSync(join(project, ".git/config"), "utf8")).toBe(config);
    expect(readFileSync(join(project, ".code-shell/settings.json"), "utf8")).toBe("original\n");
    expect(readFileSync(join(project, ".git/modules/lib/config"), "utf8")).toBe("original\n");
  }, 60_000);

  test("ordinary work goes on: commits, branches, dependencies and tool data", async () => {
    const project = repository();
    mkdirSync(join(project, ".code-shell/generated_images"), { recursive: true });
    mkdirSync(join(project, ".claude/worktrees/one/src"), { recursive: true });
    const run = await sandboxed(project);

    for (const step of [
      "echo new >> src/app.ts && git add -A && git commit -q -m second",
      "git checkout -q -b topic && echo topic >> src/app.ts && git stash -q && git stash pop -q",
      "git commit -q -a -m topic && git rebase -q main && git tag v1",
      // A branch that starts from a remote one, in both spellings.
      "git checkout -q -b copy origin/feature && git checkout -q feature",
      "git branch -q -D copy && git gc -q",
      // Packages ship editor and Git files of their own.
      "mkdir -p node_modules/pkg/.vscode && echo {} > node_modules/pkg/.vscode/settings.json",
      "echo x > node_modules/pkg/.gitmodules",
      "echo x > .code-shell/generated_images/note.txt",
      "echo x > .claude/worktrees/one/src/app.ts",
    ]) {
      expect({ step, ...(await run(step)) }).toMatchObject({ step, ok: true });
    }

    expect(git(project, "symbolic-ref", "--short", "HEAD")).toBe("feature");
    expect(git(project, "status", "--porcelain", "src")).toBe("");
    expect(readFileSync(join(project, "src/feature.ts"), "utf8")).toBe("original\n");
  }, 120_000);

  test("a refused command says what to do instead", async () => {
    const run = await sandboxed(repository());

    // Git itself may report success and only print that it could not write its config.
    const { text } = await run("git branch -u origin/feature");

    expect(text).toContain("could not");
    expect(text).toContain("Git config and hooks");
    expect(text).toContain("read-only");
  }, 60_000);

  test("a worktree child cannot point its checkout at another repository", async () => {
    const project = repository();
    const checkout = join(dirname(project), "child");
    git(project, "worktree", "add", "-q", "-b", "child", checkout);
    const admin = join(project, ".git/worktrees/child");
    const before = readFileSync(join(admin, "commondir"), "utf8");
    const run = await sandboxed(checkout, {
      writableRoots: [
        "${workspace}",
        admin,
        join(project, ".git/objects"),
        join(project, ".git/refs/heads"),
        join(project, ".git/logs/refs/heads"),
      ],
    });

    await run(`echo '${dirname(project)}/upstream/.git' > '${admin}/commondir'`);
    await run(`/bin/rm -f '${admin}/commondir' .git; echo changed > .git`);
    const commit = await run("echo child >> src/app.ts && git commit -q -a -m child");

    expect(readFileSync(join(admin, "commondir"), "utf8")).toBe(before);
    expect(commit).toMatchObject({ ok: true });
    expect(git(project, "log", "-1", "--format=%s", "child")).toBe("child");
  }, 60_000);

  test("a path the user lists as writable is writable", async () => {
    const project = repository();
    put(project, ".vscode/tasks.json");
    const run = await sandboxed(project, {
      writableRoots: ["${workspace}", "${workspace}/.vscode"],
    });

    expect(await run("echo changed > .vscode/tasks.json")).toMatchObject({ ok: true });
    await run("echo changed > .git/hooks/pre-commit");

    expect(readFileSync(join(project, ".vscode/tasks.json"), "utf8")).toBe("changed\n");
    expect(existsSync(join(project, ".git/hooks/pre-commit"))).toBe(false);
  }, 60_000);
});
