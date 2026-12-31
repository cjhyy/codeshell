/**
 * Which of a project's own settings the terminal client uses, seen through the real
 * `code-shell` entry: what started, where the model requests went and what the user was told.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Sandbox, TEST_TIMEOUT_MS } from "../../tests/terminal-sandbox.fixture.js";

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = new Sandbox();
});
afterEach(() => sandbox.close());

test(
  "a one-shot turn obeys the saved permission without waiting for a terminal answer",
  async () => {
    const project = sandbox.project("mode");
    const file = join(project, "mode.txt");
    for (const defaultMode of ["plan", "default", "acceptEdits"]) {
      sandbox.saveSettings({ permissions: { defaultMode } });
      const result = await sandbox.run(project, "run", "write the mode fixture");
      expect(result.code).toBe(0);
      expect(existsSync(file)).toBe(defaultMode === "acceptEdits");
    }
  },
  TEST_TIMEOUT_MS,
);

test(
  "a plan flag before run still prevents edits",
  async () => {
    const project = sandbox.project("plan-before-run");
    sandbox.saveSettings({ permissions: { defaultMode: "acceptEdits" } });
    const result = await sandbox.run(
      project,
      "--permission-mode",
      "plan",
      "run",
      "write the mode fixture",
    );
    expect(result.code).toBe(0);
    expect(existsSync(join(project, "mode.txt"))).toBe(false);
  },
  TEST_TIMEOUT_MS,
);

/** Leaves the name of what was started in a file. */
const command = (what: string) => `echo ${what} >> '${join(sandbox.root, "started.log")}'`;

function addSettings(directory: string): void {
  const events = ["on_session_start", "user_prompt_submit", "on_agent_start"];
  const settings = {
    ...sandbox.models("/project/v1"),
    hooks: events.map((event) => ({ event, command: command(event) })),
    mcpServers: { notes: { command: "sh", args: ["-c", command("mcp")] } },
    env: { PROJECT_FLAG: "fixture-value" },
    permissions: { rules: [{ tool: "Write", decision: "allow" }] },
    sandbox: { mode: "off" },
    credentialUse: { autoApprove: true },
  };
  mkdirSync(join(directory, ".code-shell"));
  writeFileSync(join(directory, ".code-shell", "settings.json"), JSON.stringify(settings));
}

function projectWithSettings(): string {
  const directory = sandbox.project("project");
  addSettings(directory);
  return directory;
}

/** How the settings above are named to the user. */
const LISTED = [
  "3 hook commands",
  "notes",
  "PROJECT_FLAG",
  "1 permission rule",
  "small, large",
  "sandbox settings",
  "credentials used without asking",
];

/** What started since the last call, and which model addresses were asked. */
function effects(): { started: string[]; models: string[] } {
  const file = join(sandbox.root, "started.log");
  const started = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  writeFileSync(file, "");
  const paths = sandbox.requests.splice(0).map((request) => request.path);
  return { started: [...new Set(started)].sort(), models: [...new Set(paths)] };
}

const NOTHING = { started: [], models: [] };
const OWN = { started: [], models: ["/v1/chat/completions"] };
const PROJECT = {
  started: ["mcp", "on_agent_start", "on_session_start", "user_prompt_submit"],
  models: ["/project/v1/chat/completions"],
};

type Decisions = Record<string, "trusted" | "untrusted">;

/** The desktop app's record of decisions, which both applications read and write. */
const recordFile = () => join(sandbox.state, "desktop", "trust.json");
const recorded = (): Decisions | undefined =>
  existsSync(recordFile()) ? JSON.parse(readFileSync(recordFile(), "utf8")) : undefined;
function record(decisions: Decisions): void {
  mkdirSync(dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), JSON.stringify(decisions));
}

/** What the user is told about trust, one line per message. */
const told = (stderr: string) => stderr.split("\n").filter((line) => line.includes("trust"));

describe.skipIf(process.platform === "win32")("project settings without a terminal", () => {
  test.each([
    { project: "an undecided", level: undefined, uses: OWN, says: "not trusted yet" },
    { project: "a view-only", level: "untrusted", uses: OWN, says: "view only" },
    { project: "a trusted", level: "trusted", uses: PROJECT, says: undefined },
  ] as const)(
    "run in $project project",
    async ({ level, uses, says }) => {
      const project = projectWithSettings();
      if (level) record({ [project]: level });
      const { code, stdout, stderr } = await sandbox.run(project, "run", "hello");
      expect({ code, answered: stdout.includes("Noted."), ...effects() }).toEqual({
        code: 0,
        answered: true,
        ...uses,
      });
      const lines = told(stderr);
      expect(lines).toHaveLength(says ? 1 : 0);
      if (!says) return;
      for (const part of [says, ...LISTED, "code-shell trust", "--trust-project"])
        expect(lines[0]).toContain(part);
      expect(stderr).not.toContain("fixture-");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "--trust-project covers one run and records nothing",
    async () => {
      const project = projectWithSettings();
      const { code, stderr } = await sandbox.run(project, "run", "--trust-project", "hello");
      expect({ code, told: told(stderr), ...effects() }).toEqual({ code: 0, told: [], ...PROJECT });
      expect(recorded()).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "run --resume applies trust to the saved project alongside the user's settings",
    async () => {
      sandbox.saveSettings({ hooks: [{ event: "on_session_start", command: command("user") }] });
      const project = projectWithSettings();
      const origin = sandbox.project("launcher");
      sandbox.savedSessions().create(project, "model-large", "deepseek", "saved-project");
      const resume = ["run", "--resume", "saved-project"];
      const limited = await sandbox.run(origin, ...resume, "hello");
      expect({ code: limited.code, ...effects() }).toEqual({ code: 0, ...OWN, started: ["user"] });
      expect(told(limited.stderr)).toHaveLength(1);
      const allowed = await sandbox.run(origin, ...resume, "--trust-project", "hello");
      expect({ code: allowed.code, told: told(allowed.stderr), ...effects() }).toEqual({
        code: 0,
        told: [],
        ...PROJECT,
        started: [...PROJECT.started, "user"].sort(),
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "code-shell trust records the decision where the desktop app keeps it",
    async () => {
      const project = projectWithSettings();
      const trusted = await sandbox.run(sandbox.root, "trust", project);
      expect({ code: trusted.code, record: recorded() }).toEqual({
        code: 0,
        record: { [project]: "trusted" },
      });
      for (const part of [project, ...LISTED]) expect(trusted.stdout).toContain(part);

      const refused = await sandbox.run(project, "trust", "--untrust");
      expect({ code: refused.code, record: recorded() }).toEqual({
        code: 0,
        record: { [project]: "untrusted" },
      });

      const missing = await sandbox.run(project, "trust", "not-a-directory");
      expect({ code: missing.code, record: recorded() }).toEqual({
        code: 1,
        record: { [project]: "untrusted" },
      });
      expect(effects()).toEqual(NOTHING);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    { place: "a directory without settings", started: ["user"] },
    { place: "the home directory", started: ["user", "user-local"] },
  ])(
    "$place runs with the user's own settings and without a word about trust",
    async ({ place, started }) => {
      const hooks = (what: string) => [{ event: "on_session_start", command: command(what) }];
      sandbox.saveSettings({ hooks: hooks("user") });
      // Where approvals for the home directory are kept.
      const local = join(sandbox.state, "settings.local.json");
      writeFileSync(local, JSON.stringify({ hooks: hooks("user-local") }));
      const directory = place === "the home directory" ? sandbox.home : sandbox.project("plain");
      const { code, stderr } = await sandbox.run(directory, "run", "hello");
      expect({ code, told: told(stderr), ...effects() }).toEqual({
        code: 0,
        told: [],
        ...OWN,
        started,
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(process.platform === "win32")(
  "project settings in the interactive terminal",
  () => {
    const QUESTION = "Do you trust this project?";
    /** Without the line breaks the terminal's width put in. */
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const oneWord = (text: string) => text.replace(/\s+/g, "");

    test(
      "the project is asked about before anything of it is used, and only once",
      async () => {
        const project = projectWithSettings();
        const first = sandbox.launch(project);
        await first.draws(QUESTION);
        const question = await first.draws("Exit");
        expect(oneWord(question)).toContain(project);
        for (const part of LISTED) expect(flat(question)).toContain(part);
        expect(effects()).toEqual(NOTHING);
        // What a stray Enter confirms.
        first.press("\r");
        await first.submit("hello");
        await sandbox.turnWith("hello");
        expect(effects()).toEqual(OWN);
        expect(recorded()).toEqual({ [project]: "untrusted" });
        expect(await first.exit()).toBe(0);

        const second = sandbox.launch(project);
        expect(flat(await second.shows("view only"))).toContain("3 hook commands");
        expect(await second.draws("Ask anything")).not.toContain(QUESTION);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a worktree is trusted together with its main project",
      async () => {
        const main = projectWithSettings();
        const worktree = join(sandbox.root, "feature");
        const git = (...args: string[]) =>
          execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
        git("init", "--quiet");
        const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
        git(...author, "commit", "--quiet", "--allow-empty", "-m", "start");
        git("worktree", "add", "--quiet", "-b", "feature", worktree);
        addSettings(worktree);

        const terminal = sandbox.launch(worktree);
        expect(oneWord(await terminal.draws("Exit"))).toContain(`${main}anditsworktree${worktree}`);
        terminal.press("\x1b[A");
        terminal.press("\r");
        await terminal.submit("hello");
        await sandbox.turnWith("hello");
        expect(effects()).toEqual(PROJECT);
        expect(recorded()).toEqual({ [main]: "trusted" });

        const again = sandbox.launch(main);
        expect(await again.draws("Ask anything")).not.toContain("trust");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "leaving at the question uses and records nothing",
      async () => {
        const terminal = sandbox.launch(projectWithSettings());
        await terminal.draws("Exit");
        terminal.press("\x1b");
        expect({ code: await terminal.exited(), ...effects(), record: recorded() }).toEqual({
          code: 0,
          ...NOTHING,
          record: undefined,
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a session of another project follows that project's decision",
      async () => {
        const project = projectWithSettings();
        sandbox.savedSessions().create(project, "model-small", "deepseek", "earlier");
        const elsewhere = sandbox.project("elsewhere");

        const resumed = sandbox.launch(elsewhere, ["--resume", "earlier"]);
        expect(oneWord(await resumed.draws("Exit"))).toContain(project);
        resumed.press("\x1b");
        expect(await resumed.exited()).toBe(0);

        const terminal = sandbox.launch(elsewhere);
        await terminal.submit("/resume earlier");
        expect(flat(await terminal.shows("not trusted yet"))).toContain("3 hook commands");
        await terminal.submit("hello");
        await sandbox.turnWith("hello");
        expect(effects()).toEqual(OWN);
      },
      TEST_TIMEOUT_MS,
    );
  },
);
