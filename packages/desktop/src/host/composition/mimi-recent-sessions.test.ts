import { externalSessionsHidden } from "@cjhyy/code-shell-pet/browser";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "@cjhyy/code-shell-capability-coding/orchestration";
import { PET_MANAGER_TOOL_CATALOG } from "@cjhyy/code-shell-pet/capability";
import { sessionSelectorId } from "@cjhyy/code-shell-pet/disclosure";
import { PetStateAggregator } from "../../main/pet/pet-state-aggregator.js";
import type { ListSessions } from "../../shared/disk-session-query.js";
import { externalSessionReaders } from "./external-session-readers.js";
import { readFocusDigests } from "./focus-digests.js";
import { hostedMimiSessionDirectory } from "./mimi-session-directory-host.js";
import { createMimiExternalActivity } from "./mimi-external-activity.js";
import {
  claudeTitleText,
  codexTitleText,
  externalSessionPage,
  parseClaudeAgents,
  parseMimiRecentSessionsParams,
  readMimiRecentSessions,
  type MimiRecentScopes,
} from "./mimi-recent-sessions";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const everywhere = { includeUnregistered: true, projectRoots: [] };

function lines(...records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function write(file: string, content: string, mtime: number): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, mtime / 1000, mtime / 1000);
}

function claudeSession(
  home: string,
  id: string,
  entrypoint: string,
  mtime: number,
  cwd = "/work/app",
): void {
  write(
    join(home, "projects", encodeCwd(cwd), `${id}.jsonl`),
    lines(
      {
        type: "user",
        cwd,
        sessionId: id,
        entrypoint,
        message: { role: "user", content: `Fix the login bug (${id})` },
      },
      {
        type: "assistant",
        cwd,
        sessionId: id,
        entrypoint,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Patched; run the tests?" }],
        },
      },
      {
        type: "assistant",
        cwd,
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "sub-agent chatter" }] },
      },
    ),
    mtime,
  );
}

function codexSession(
  home: string,
  id: string,
  originator: string,
  mtime: number,
  finished: boolean | "aborted",
  cwd = "/work/app",
): void {
  write(
    join(home, "sessions", "2026", "12", "02", `rollout-2026-12-02T10-00-00-${id}.jsonl`),
    lines(
      { type: "session_meta", payload: { id, cwd, originator, source: "vscode" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `Refresh the model list (${id})` }],
        },
      },
      { type: "event_msg", payload: { type: "task_started" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Updated the catalog." }],
        },
      },
      ...(finished === "aborted"
        ? [{ type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } }]
        : finished
          ? [{ type: "event_msg", payload: { type: "task_complete" } }]
          : []),
    ),
    mtime,
  );
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mimi-recent-"));
  const claudeHome = join(root, "claude");
  const codexHome = join(root, "codex");
  return {
    root,
    claudeHome,
    codexHome,
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("readMimiRecentSessions", () => {
  test("lists interactive sessions with live state and drops CodeShell's own runs", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "11111111-1111-4111-8111-111111111111", "cli", NOW - 60_000);
      claudeSession(f.claudeHome, "22222222-2222-4222-8222-222222222222", "sdk-cli", NOW - 30_000);
      codexSession(
        f.codexHome,
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "Codex Desktop",
        NOW - 120_000,
        false,
      );
      codexSession(
        f.codexHome,
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "codeshell",
        NOW - 10_000,
        true,
      );
      codexSession(
        f.codexHome,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "codex_exec",
        NOW - 10_000,
        true,
      );
      write(
        join(f.codexHome, "session_index.jsonl"),
        lines(
          { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", thread_name: "Old name", updated_at: "x" },
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            thread_name: "Model catalog",
            updated_at: "y",
          },
        ),
        NOW,
      );
      let agentCalls = 0;
      const snapshot = await readMimiRecentSessions({
        readers: externalSessionReaders,
        sinceDays: 1,
        scopes: { claude: everywhere, codex: everywhere },
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => {
          agentCalls += 1;
          return JSON.stringify([
            {
              kind: "interactive",
              pid: 1,
              sessionId: "11111111-1111-4111-8111-111111111111",
              status: "waiting",
              waitingFor: "permission prompt",
            },
          ]);
        },
      });
      expect(agentCalls).toBe(1);
      expect(snapshot.sources).toEqual({ claude: { enabled: true }, codex: { enabled: true } });
      expect(snapshot.sessions).toEqual([
        {
          source: "claude",
          sessionId: "11111111-1111-4111-8111-111111111111",
          cwd: "/work/app",
          title: "Fix the login bug (11111111-1111-4111-8111-111111111111)",
          lastActiveAt: NOW - 60_000,
          status: "waiting",
          waitingFor: "permission prompt",
          latest: { role: "assistant", text: "Patched; run the tests?" },
        },
        {
          source: "codex",
          sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          cwd: "/work/app",
          title: "Model catalog",
          lastActiveAt: NOW - 120_000,
          status: "running",
          latest: { role: "assistant", text: "Updated the catalog." },
        },
      ]);
    } finally {
      f.done();
    }
  });

  test("a disabled source is never read, and old or quiet sessions report no live state", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "33333333-3333-4333-8333-333333333333", "cli", NOW - 60_000);
      codexSession(
        f.codexHome,
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "Codex Desktop",
        NOW - 3 * 60 * 60_000,
        false,
      );
      codexSession(
        f.codexHome,
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        "Codex Desktop",
        NOW - 3 * 86_400_000,
        true,
      );
      const scopes: MimiRecentScopes = { claude: null, codex: everywhere };
      const snapshot = await readMimiRecentSessions({
        readers: externalSessionReaders,
        sinceDays: 1,
        scopes,
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => {
          throw new Error("a disabled source must not run its CLI");
        },
      });
      expect(snapshot.sources.claude).toEqual({ enabled: false });
      // The open turn has been quiet for hours: no "running" claim.
      expect(snapshot.sessions.map((row) => [row.sessionId, row.status])).toEqual([
        ["dddddddd-dddd-4ddd-8ddd-dddddddddddd", undefined],
      ]);
      const week = await readMimiRecentSessions({
        readers: externalSessionReaders,
        sinceDays: 7,
        scopes,
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
      });
      expect(week.sessions.map((row) => row.sessionId)).toEqual([
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      ]);
    } finally {
      f.done();
    }
  });

  test("CodeShell's own runs never crowd out the user's sessions", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "55555555-5555-4555-8555-555555555555", "cli", NOW - 50 * 60_000);
      for (let i = 0; i < 35; i += 1)
        claudeSession(
          f.claudeHome,
          `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`,
          "sdk-cli",
          NOW - i * 60_000,
        );
      for (let i = 0; i < 35; i += 1)
        codexSession(
          f.codexHome,
          `77777777-7777-4777-8777-${String(i).padStart(12, "0")}`,
          "codex_exec",
          NOW - i * 60_000,
          true,
        );
      codexSession(
        f.codexHome,
        "88888888-8888-4888-8888-888888888888",
        "Codex Desktop",
        NOW - 50 * 60_000,
        true,
      );
      const snapshot = await readMimiRecentSessions({
        readers: externalSessionReaders,
        sinceDays: 1,
        scopes: { claude: everywhere, codex: everywhere },
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => "[]",
      });
      expect(snapshot.sessions.map((row) => row.sessionId)).toEqual([
        "55555555-5555-4555-8555-555555555555",
        "88888888-8888-4888-8888-888888888888",
      ]);
    } finally {
      f.done();
    }
  });

  test("an interrupted Codex turn is not reported as running", async () => {
    const f = fixture();
    try {
      codexSession(
        f.codexHome,
        "99999999-9999-4999-8999-999999999999",
        "Codex Desktop",
        NOW - 60_000,
        "aborted",
      );
      const snapshot = await readMimiRecentSessions({
        readers: externalSessionReaders,
        sinceDays: 1,
        scopes: { claude: null, codex: everywhere },
        now: NOW,
        codexHome: f.codexHome,
      });
      expect(snapshot.sessions.map((row) => [row.sessionId, row.status])).toEqual([
        ["99999999-9999-4999-8999-999999999999", undefined],
      ]);
    } finally {
      f.done();
    }
  });

  test("the shortest range is a rolling 24 hours, so late-night work stays visible", async () => {
    const f = fixture();
    try {
      const earlyMorning = new Date(2026, 11, 2, 1, 0).getTime();
      const lateNight = new Date(2026, 11, 1, 23, 30).getTime();
      const dayBefore = new Date(2026, 11, 0, 23, 30).getTime();
      codexSession(
        f.codexHome,
        "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa",
        "Codex Desktop",
        lateNight,
        true,
      );
      codexSession(
        f.codexHome,
        "bbbbbbbb-1111-4bbb-8bbb-bbbbbbbbbbbb",
        "Codex Desktop",
        dayBefore,
        true,
      );
      const read = (sinceDays: 1 | 3) =>
        readMimiRecentSessions({
          readers: externalSessionReaders,
          sinceDays,
          scopes: { claude: null, codex: everywhere },
          now: earlyMorning,
          codexHome: f.codexHome,
        });
      expect((await read(1)).sessions.map((row) => row.sessionId)).toEqual([
        "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa",
      ]);
      expect((await read(3)).sessions.map((row) => row.sessionId)).toEqual([
        "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa",
        "bbbbbbbb-1111-4bbb-8bbb-bbbbbbbbbbbb",
      ]);
    } finally {
      f.done();
    }
  });

  test("a failing CLI status read keeps the listing", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "44444444-4444-4444-8444-444444444444", "cli", NOW - 60_000);
      const snapshot = await readMimiRecentSessions({
        readers: externalSessionReaders,
        sinceDays: 1,
        scopes: { claude: everywhere, codex: null },
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => {
          throw new Error("claude not installed");
        },
      });
      expect(snapshot.sessions).toHaveLength(1);
      expect(snapshot.sessions[0]!.status).toBeUndefined();
      expect(snapshot.sources.claude).toEqual({ enabled: true });
    } finally {
      f.done();
    }
  });
});

describe("recent session inputs", () => {
  test("Codex goal threads are titled by their goal; injected context never shows", () => {
    const goal =
      '<codex_internal_context source="user_goal">\nUser set the goal: "Ship the relay"\nUser set goal status: "active".\n</codex_internal_context>';
    expect(codexTitleText(goal)).toBe("Ship the relay");
    expect(
      codexTitleText('<codex_internal_context source="other">x</codex_internal_context> Fix it'),
    ).toBe("Fix it");
    expect(codexTitleText("Plain prompt")).toBe("Plain prompt");
    // Discovery cuts titles at 200 characters, which can drop the closing tag or quote.
    expect(codexTitleText('<codex_internal_context source="other">long context cut')).toBe("");
    expect(
      codexTitleText(
        '<codex_internal_context source="user_goal">\nUser set the goal: "Ship the re',
      ),
    ).toBe("Ship the re");
    expect(claudeTitleText('<pasted_content id="1">notes</pasted_content> review')).toBe(
      "notes review",
    );
  });

  test("claude agents states map only from known structured values", () => {
    const states = parseClaudeAgents(
      JSON.stringify([
        { kind: "interactive", sessionId: "a", status: "busy" },
        { kind: "interactive", sessionId: "b", status: "idle" },
        { kind: "background", sessionId: "c", state: "blocked" },
        { kind: "background", sessionId: "d", state: "done" },
        { kind: "interactive", sessionId: "e", status: "something-new" },
        { kind: "interactive", status: "busy" },
      ]),
    );
    expect([...states]).toEqual([
      ["a", { status: "running" }],
      ["b", { status: "idle" }],
      ["c", { status: "waiting" }],
    ]);
    expect(parseClaudeAgents("not json").size).toBe(0);
  });

  test("range requests accept only the offered windows", () => {
    expect(parseMimiRecentSessionsParams({ sinceDays: 3 })).toEqual({ sinceDays: 3 });
    for (const bad of [undefined, {}, { sinceDays: 2 }, { sinceDays: 1, extra: true }, []])
      expect(() => parseMimiRecentSessionsParams(bad)).toThrow();
  });
});

test("the mobile drawer pages older CLI sessions across identical activity times", () => {
  const f = fixture();
  const scopes = { codex: everywhere, claude: null };
  try {
    for (let i = 0; i < 43; i++) {
      const id = "aaaaaaaa-aaaa-4aaa-8aaa-" + String(i).padStart(12, "0");
      codexSession(f.codexHome, id, i === 0 ? "codeshell" : "Codex Desktop", NOW, false);
    }
    const first = externalSessionPage({ source: "codex" }, scopes, {
      ...f,
      readers: externalSessionReaders,
    });
    expect(first.sessions).toHaveLength(40);
    const last = externalSessionPage(first.next!, scopes, {
      ...f,
      readers: externalSessionReaders,
    });
    expect(last.sessions).toHaveLength(2);
    expect(last.next).toBeNull();
    expect(new Set([...first.sessions, ...last.sessions].map((s) => s.sessionId)).size).toBe(42);
    expect(
      externalSessionPage({ source: "claude" }, scopes, { ...f, readers: externalSessionReaders }),
    ).toEqual({
      enabled: false,
      sessions: [],
      next: null,
    });
  } finally {
    f.done();
  }
});

test("Claude sessions show their last message time and still page by file time", async () => {
  const f = fixture();
  const scopes = { claude: everywhere, codex: null };
  const said = (i: number) => NOW - 3 * 86_400_000 + i * 1_000;
  try {
    // Idle terminal sessions: the CLI keeps rewriting bookkeeping, so every
    // file was touched within the hour although nobody spoke for days.
    for (let i = 0; i < 42; i++) {
      const id = "bbbbbbbb-bbbb-4bbb-8bbb-" + String(i).padStart(12, "0");
      write(
        join(f.claudeHome, "projects", "-work-app", `${id}.jsonl`),
        lines(
          {
            type: "user",
            cwd: "/work/app",
            sessionId: id,
            entrypoint: "cli",
            timestamp: new Date(said(i)).toISOString(),
            message: { role: "user", content: `task ${i}` },
          },
          { type: "cost-state", sessionId: id, totalCostUSD: 0 },
        ),
        // File times run against message times: paging must follow the files.
        NOW - i * 60_000,
      );
    }
    const first = externalSessionPage({ source: "claude" }, scopes, {
      ...f,
      readers: externalSessionReaders,
    });
    const rest = externalSessionPage(first.next!, scopes, {
      ...f,
      readers: externalSessionReaders,
    });
    const rows = [...first.sessions, ...rest.sessions];
    expect(rest.next).toBeNull();
    expect(new Set(rows.map((row) => row.sessionId)).size).toBe(42);
    for (const row of rows) expect(row.lastActiveAt).toBe(said(Number(row.sessionId.slice(-12))));

    const snapshot = await readMimiRecentSessions({
      readers: externalSessionReaders,
      scopes,
      sinceDays: 7,
      now: NOW,
      claudeHome: f.claudeHome,
      codexHome: f.codexHome,
      claudeAgents: async () => "[]",
    });
    expect(snapshot.sessions.length).toBeGreaterThan(0);
    for (const row of snapshot.sessions) expect(row.lastActiveAt).toBeLessThan(NOW - 86_400_000);
  } finally {
    f.done();
  }
});

test("workbench and Sessions share source identities, current scope and read-only history", async () => {
  const f = fixture();
  try {
    const id = "11111111-1111-4111-8111-111111111111";
    const project = join(f.root, "project");
    mkdirSync(project);
    const sessionsDir = join(f.root, "native");
    const nativeFile = join(sessionsDir, id, "transcript.jsonl");
    const ccFile = join(f.claudeHome, "projects", encodeCwd(project), `${id}.jsonl`);
    const cxDir = join(f.codexHome, "sessions", "2026", "12", "02");
    const cxFile = join(cxDir, `rollout-2026-12-02T10-00-00-${id}.jsonl`);
    const olderRollout = join(cxDir, "rollout-older.jsonl");
    write(
      join(sessionsDir, id, "state.json"),
      JSON.stringify({ cwd: project, title: "Native fixture" }),
      NOW,
    );
    write(
      nativeFile,
      lines(
        { type: "message", data: { role: "user", content: "目录验收：最初请求" } },
        { type: "message", data: { role: "assistant", content: "目录验收：最新结果" } },
        { type: "message", data: { role: "user", content: "目录验收：后来问题" } },
      ),
      NOW,
    );
    claudeSession(f.claudeHome, id, "cli", NOW - 10_000, project);
    codexSession(f.codexHome, id, "codex_vscode", NOW - 20_000, true, project);
    write(
      olderRollout,
      lines(
        { type: "session_meta", payload: { id, cwd: project, originator: "codex_vscode" } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Codex 初始请求 🧪" }],
          },
        },
      ),
      NOW - 30_000,
    );
    const originals = [nativeFile, ccFile, cxFile, olderRollout].map((file) => readFileSync(file));
    let probes = 0;
    let dispatches = 0;
    let projectOff = false;
    let claudeOn = true;
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readDigests: readFocusDigests,
      recentOptions: {
        ...f,
        now: NOW,
        claudeAgents: async () => {
          probes++;
          return "[]";
        },
      },
      readSettings: (_cwd, scope) =>
        scope === "user"
          ? { pet: { externalSessions: { visible: { "claude-code": claudeOn, codex: true } } } }
          : projectOff
            ? { capabilityOverrides: { pet: { "externalSessions.visible.codex": "off" } } }
            : {},
    });
    let nativeVisible = true;
    let revokeOnRead = false;
    const catalog: ListSessions = async ({ sessionId }) => ({
      sessions:
        nativeVisible && (!sessionId || sessionId === id)
          ? [
              {
                id,
                engineSessionId: id,
                cwd: project,
                title: "Native fixture",
                updatedAt: NOW,
                origin: "desktop",
              },
            ]
          : [],
      nextCursor: null,
    });
    const projection = new PetStateAggregator({
      bridge: {
        hasLiveWorker: () => false,
        subscribePetProjection: () => () => {},
        requestPetProjectionSnapshot: async () => null,
      },
      listDiskSessions: catalog,
      catalogRefreshIntervalMs: 0,
    });
    await projection.start();
    const readDirectory = hostedMimiSessionDirectory(catalog, async (input) => {
      const reply = await activity.directory(input, sessionsDir);
      if (revokeOnRead) nativeVisible = false;
      return reply;
    });
    const tool = PET_MANAGER_TOOL_CATALOG.find(({ definition }) => definition.name === "Sessions")!;
    const selector = sessionSelectorId(id);
    const invoke = async (args: Record<string, unknown>) =>
      String(
        await tool.execute(args, {
          runScopedServices: {
            petSessionsDirectory: readDirectory,
            petWorkspaces: [{ id: "w", name: "Fixture" }],
            petReusableSessions: [{ id: selector, workspaceId: "w", name: "Native fixture" }],
            requestPetWorkDelegation: () => {
              dispatches++;
              return { ok: true };
            },
          },
        } as never),
      );

    // Before the projection reports the project list nothing is read, and the reply
    // says so structurally so the workbench reads again instead of keeping it.
    const early = await activity.recent({ sinceDays: 1 });
    expect(early.sessions).toEqual([]);
    expect(early.sources).toEqual({
      claude: { enabled: true, error: "project list not loaded", waiting: true },
      codex: { enabled: true, error: "project list not loaded", waiting: true },
    });
    expect(
      JSON.parse(await invoke({ action: "list" })).sessions.map((row: { id: string }) => row.id),
    ).toEqual([`cs:${id}`]);
    await activity.snapshot({ projectCwds: [project] });
    const sessions = JSON.parse(await invoke({ action: "list" })).sessions;
    expect(sessions.map((row: { id: string }) => row.id)).toEqual([
      `cs:${id}`,
      `cc:${id}`,
      `codex:${id}`,
    ]);
    expect(sessions.map((row: { canContinue: boolean }) => row.canContinue)).toEqual([
      true,
      false,
      false,
    ]);
    expect(probes).toBe(0);

    const workbench = await activity.recent({ sinceDays: 1 });
    expect(workbench.sources).toEqual({ claude: { enabled: true }, codex: { enabled: true } });
    expect(workbench.sessions.map((row) => row.sessionId)).toEqual([id, id]);
    expect(workbench.sessions.map((row) => row.source)).toEqual(["claude", "codex"]);
    expect(
      projection.getSnapshot().sessions.map(({ agentSessionId, title }) => [agentSessionId, title]),
    ).toEqual([[id, sessions[0].title]]);
    projection.stop();
    expect(probes).toBe(1);

    const searched = JSON.parse(await invoke({ action: "search", query: "目录验收" })).matches;
    expect(searched.map((row: { id: string }) => row.id)).toEqual([`cs:${id}`]);
    const native = JSON.parse(await invoke({ action: "describe", session_id: selector }));
    expect(native).toMatchObject({
      initialRequest: { text: "目录验收：最初请求" },
      latestRequest: { text: "目录验收：后来问题" },
      latestResult: { text: "目录验收：最新结果" },
      canContinue: true,
    });
    const claude = JSON.parse(await invoke({ action: "describe", session_id: `cc:${id}` }));
    expect(claude).toMatchObject({
      latestResult: { text: "Patched; run the tests?" },
      canContinue: false,
    });
    const codex = JSON.parse(await invoke({ action: "describe", session_id: `codex:${id}` }));
    expect(codex).toMatchObject({
      initialRequest: { text: "Codex 初始请求 🧪" },
      latestResult: { text: "Updated the catalog." },
      canContinue: false,
    });
    for (const [query, ref] of [
      ["Patched", `cc:${id}`],
      ["catalog", `codex:${id}`],
    ]) {
      const { matches } = JSON.parse(await invoke({ action: "search", query }));
      expect(matches.map((row: { id: string }) => row.id)).toEqual([ref]);
      const described = JSON.parse(
        await invoke({ action: "describe", session_id: matches[0].sessionId }),
      );
      expect(described.id).toBe(ref);
      expect(described.canContinue).toBe(false);
      expect(described.continuation).toBeNull();
    }

    projectOff = true;
    claudeOn = false;
    for (const ref of [`cc:${id}`, `codex:${id}`])
      expect(await invoke({ action: "describe", session_id: ref })).toContain("unavailable");
    expect(JSON.parse(await invoke({ action: "list" })).sessions).toHaveLength(1);
    expect((await activity.recent({ sinceDays: 1 })).sessions).toEqual([]);
    expect(probes).toBe(1);
    revokeOnRead = true;
    expect(await invoke({ action: "describe", session_id: `cs:${id}` })).toContain(
      "not an available",
    );
    expect(JSON.parse(await invoke({ action: "list" })).sessions).toEqual([]);
    console.log(
      "MIMI_WORKBENCH_EVIDENCE " +
        JSON.stringify({
          workbenchNative: 1,
          workbenchExternal: workbench.sessions.length,
          list: sessions.length,
          nativeSearch: searched.length,
          liveProbeFixture: probes,
          delegation: dispatches,
        }),
    );
    expect(dispatches).toBe(0);
    expect([nativeFile, ccFile, cxFile, olderRollout].map((file) => readFileSync(file))).toEqual(
      originals,
    );
  } finally {
    f.done();
  }
});

test("Sessions shares bounded Codex rollout evidence across search and describe", async () => {
  const f = fixture();
  try {
    const project = join(f.root, "project");
    const other = join(f.root, "outside");
    let otherVisible = false;
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readDigests: readFocusDigests,
      recentOptions: { codexHome: f.codexHome, claudeHome: f.claudeHome, liveStatus: false },
      readSettings: (cwd, scope) =>
        scope === "project" && (cwd === project || (otherVisible && cwd === other))
          ? { capabilityOverrides: { pet: { "externalSessions.visible.codex": "on" } } }
          : externalSessionsHidden(scope),
    });
    await activity.snapshot({ projectCwds: [project, other] });
    const message = (role: "user" | "assistant", text: string) => ({
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      },
    });
    const pad = (size: number) => ({ type: "padding", value: "x".repeat(size) });
    const roll = (id: string, name: string, age: number, records: unknown[], cwd = project) =>
      write(
        join(f.codexHome, "sessions", `rollout-${id}-${name}.jsonl`),
        lines({ type: "session_meta", payload: { id, cwd, originator: "vscode" } }, ...records),
        NOW - age * 1_000,
      );
    roll("new-cut", "a", 2, [message("user", "最初"), message("assistant", "旧结果")]);
    roll("new-cut", "b", 1, [
      message("user", "再问"),
      message("assistant", "可见的新答案"),
      pad(310_000),
    ]);
    roll("first-cut", "a", 2, [
      message("user", "🧪".repeat(140_000)),
      message("assistant", "旧结果"),
    ]);
    roll("first-cut", "b", 1, [message("user", "后来的问题"), message("assistant", "新结果")]);
    roll("prior", "a", 2, [message("user", "同线程旧卷独有词🐱")]);
    roll("prior", "b", 1, [message("user", "再次确认"), message("assistant", "最新交付")]);
    roll("prior", "outside", 0, [message("user", "隐藏项目独有")], other);
    roll("equal-time", "a", 1, [message("user", "并列甲"), message("assistant", "共同证据")]);
    roll("equal-time", "b", 1, [message("user", "并列乙"), message("assistant", "共同证据")]);
    roll("gap", "a", 2, [message("user", "原始请求"), message("assistant", "旧回答")]);
    roll("gap", "b", 1, [
      message("user", "较新请求"),
      message("assistant", "较新回答"),
      pad(600_000),
    ]);
    roll("boundary", "a", 1, [
      pad(262_050),
      message("user", "跨首尾窗口短行"),
      message("assistant", "短行结果"),
    ]);
    for (const size of [6, 7]) {
      for (let i = 0; i < size; i++)
        roll(`count-${size}`, String(i), size - i, [message("user", `卷${i}`)]);
    }

    const tool = PET_MANAGER_TOOL_CATALOG.find(({ definition }) => definition.name === "Sessions")!;
    const invoke = async (query: Record<string, unknown>) =>
      JSON.parse(
        String(
          await tool.execute(query, {
            runScopedServices: {
              petSessionsDirectory: (input: unknown) =>
                activity.directory({ query: input, nativeIds: [] }, f.root),
            },
          } as never),
        ),
      );
    const search = (query: string) => invoke({ action: "search", query });
    const detail = (session_id: string) => invoke({ action: "describe", session_id });
    const newest = await search("可见的新答案");
    expect(newest.matches.map(({ id }: { id: string }) => id)).toEqual(["codex:new-cut"]);
    expect(await detail(newest.matches[0].id)).toMatchObject({
      initialRequest: { text: "最初" },
      latestRequest: { text: "再问" },
      latestResult: { text: "可见的新答案" },
      canContinue: false,
      truncated: false,
    });
    expect(await detail("codex:first-cut")).toMatchObject({
      initialRequest: null,
      latestRequest: { text: "后来的问题" },
      latestResult: { text: "新结果" },
      truncated: true,
    });
    const old = await search("旧卷独有词🐱");
    expect(old.matches.map(({ id }: { id: string }) => id)).toEqual(["codex:prior"]);
    expect(await detail(old.matches[0].id)).toMatchObject({
      initialRequest: { text: "同线程旧卷独有词🐱" },
      latestRequest: { text: "再次确认" },
      latestResult: { text: "最新交付" },
      truncated: false,
    });
    expect((await search("隐藏项目独有")).matches).toEqual([]);
    otherVisible = true;
    roll("new-cut", "other", 3, [message("user", "另一个已授权项目独有")], other);
    expect((await search("另一个已授权项目独有")).matches).toEqual([]);
    expect((await detail("codex:new-cut")).initialRequest.text).toBe("最初");
    otherVisible = false;
    expect((await search("并列乙")).matches[0].id).toBe("codex:equal-time");
    expect((await search("共同证据")).matches[0].snippets).toHaveLength(1);
    expect(await detail("codex:equal-time")).toMatchObject({
      initialRequest: null,
      latestRequest: null,
      latestResult: null,
      truncated: true,
    });
    expect(await detail("codex:gap")).toMatchObject({
      initialRequest: { text: "原始请求" },
      latestRequest: null,
      latestResult: null,
      truncated: true,
    });
    expect((await search("较新回答")).matches[0].id).toBe("codex:gap");
    expect(await detail("codex:boundary")).toMatchObject({
      initialRequest: { text: "跨首尾窗口短行" },
      latestResult: { text: "短行结果" },
      truncated: false,
    });
    expect(await detail("codex:count-6")).toMatchObject({
      initialRequest: { text: "卷0" },
      latestRequest: { text: "卷5" },
      truncated: false,
    });
    expect(await detail("codex:count-7")).toMatchObject({
      initialRequest: null,
      latestRequest: { text: "卷6" },
      truncated: true,
    });
    const clock = spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(10_001);
    try {
      expect(await search("可见的新答案")).toMatchObject({ matches: [], truncated: true });
    } finally {
      clock.mockRestore();
    }
  } finally {
    f.done();
  }
});

describe("Codex rollout metadata first line", () => {
  type Ending = "lf" | "crlf" | "eof" | "partial" | "extra" | "invalid";
  const framing = {
    plain: ["", ""],
    BOM: ["\uFEFF", ""],
    NBSP: ["", "\u00A0"],
    TAB: ["", "\t"],
    garbage: ["", "x"],
  } as const;
  type Framing = keyof typeof framing;
  const cases: [string, number, boolean, Ending, boolean, Framing?][] = [
    ["single 65535 LF", 65535, false, "lf", true],
    ["resumed 65535 LF", 65535, true, "lf", true],
    ["single 65536 LF", 65536, false, "lf", true],
    ["resumed 65536 LF", 65536, true, "lf", true],
    ["single 65537 LF", 65537, false, "lf", false],
    ["resumed 65537 LF", 65537, true, "lf", false],
    ["single 65536 CRLF", 65536, false, "crlf", true],
    ["resumed 65536 CRLF", 65536, true, "crlf", true],
    ["65537 CRLF", 65537, false, "crlf", false],
    ["exactly 65536 at EOF", 65536, false, "eof", true],
    ["partial JSON at EOF", 65536, false, "partial", false],
    ["valid JSON prefix followed by a non-delimiter", 65536, false, "extra", false],
    ["invalid JSON before LF", 65536, false, "invalid", false],
  ];
  for (const resumed of [false, true]) {
    const volume = resumed ? "resumed" : "single";
    for (const affix of ["BOM", "NBSP", "TAB", "garbage"] as const) {
      for (const bytes of [512, 65536]) {
        cases.push([
          `${volume} ${bytes} with ${affix}`,
          bytes,
          resumed,
          "lf",
          affix !== "garbage",
          affix,
        ]);
      }
    }
    for (const affix of ["BOM", "NBSP"] as const) {
      cases.push([`${volume} 65537 with ${affix}`, 65537, resumed, "lf", false, affix]);
    }
  }
  test.each(cases)(
    "agrees across workbench and Sessions for %s",
    async (_name, bytes, resumed, ending, valid, affix = "plain") => {
      const f = fixture();
      try {
        const id = "metadata-boundary";
        const ref = `codex:${id}`;
        const project = join(f.root, affix === "plain" ? "project" : "project\u00A0folder");
        mkdirSync(project);
        const meta = (size: number, decoration: Framing = "plain") => {
          const lead = JSON.stringify({
            type: "session_meta",
            payload: { id, cwd: project, originator: "vscode", base_instructions: { text: "" } },
          });
          const [before, after] = framing[decoration];
          const tail = '🐱"}}}' + after;
          const prefix = before + lead.slice(0, -4);
          const line = prefix + "x".repeat(size - Buffer.byteLength(prefix + tail)) + tail;
          expect(Buffer.byteLength(line)).toBe(size);
          return line;
        };
        const message = (role: "user" | "assistant", text: string) => ({
          type: "response_item",
          payload: {
            type: "message",
            role,
            content: [{ type: role === "user" ? "input_text" : "output_text", text }],
          },
        });
        const oldAsk = "最初的问题";
        const oldAnswer = "旧卷独有答案🐱";
        const newAsk = "最新的问题";
        const newAnswer = "新卷独有答案🙂";
        const entries = lines(message("user", newAsk), message("assistant", newAnswer));
        const newRecord = meta(ending === "partial" ? bytes + 1 : bytes, affix);
        const contents = {
          lf: `${newRecord}\n${entries}`,
          crlf: `${newRecord}\r\n${entries}`,
          eof: newRecord,
          partial: newRecord.slice(0, -1),
          extra: `${newRecord}x\n${entries}`,
          invalid: `${newRecord.slice(0, -1)}x\n${entries}`,
        }[ending];
        const newer = join(f.codexHome, "sessions", "rollout-new.jsonl");
        const older = join(f.codexHome, "sessions", "rollout-old.jsonl");
        const originals = new Map([[newer, contents]]);
        if (resumed)
          originals.set(
            older,
            `${meta(512)}\n${lines(message("user", oldAsk), message("assistant", oldAnswer))}`,
          );
        for (const [file, content] of originals)
          write(file, content, file === newer ? NOW : NOW - 99_000);

        const activity = createMimiExternalActivity({
          readers: externalSessionReaders,
          readDigests: readFocusDigests,
          recentOptions: { ...f, now: NOW, liveStatus: false },
          readSettings: (_cwd, scope) =>
            scope === "project"
              ? { capabilityOverrides: { pet: { "externalSessions.visible.codex": "on" } } }
              : {},
        });
        await activity.snapshot({ projectCwds: [project] });
        const directory = hostedMimiSessionDirectory(
          async () => ({ sessions: [], nextCursor: null }),
          (input) => activity.directory(input, f.root),
        );
        const tool = PET_MANAGER_TOOL_CATALOG.find(
          ({ definition }) => definition.name === "Sessions",
        )!;
        const invoke = async (query: Record<string, unknown>) => {
          const raw = String(
            await tool.execute(query, {
              runScopedServices: { petSessionsDirectory: directory },
            } as never),
          );
          return raw.startsWith("Error:") ? raw : JSON.parse(raw);
        };
        const workbench = (await activity.recent({ sinceDays: 1 })).sessions;
        const listed = (await invoke({ action: "list" })).sessions;
        const visible = valid || resumed;
        const expectedAnswer = valid
          ? ending === "eof"
            ? null
            : newAnswer
          : resumed
            ? oldAnswer
            : null;
        expect(workbench).toHaveLength(visible ? 1 : 0);
        expect(workbench[0]?.latest?.text ?? null).toBe(expectedAnswer);
        expect(listed).toHaveLength(visible ? 1 : 0);
        expect(listed.map(({ id }) => id)).toEqual(visible ? [ref] : []);

        const queryNew = await invoke({ action: "search", query: newAnswer });
        const queryOld = await invoke({ action: "search", query: oldAnswer });
        const describe = (session_id: string) => invoke({ action: "describe", session_id });
        const details = await Promise.all(
          [...listed, ...queryNew.matches, ...queryOld.matches].map(({ id }) => describe(id)),
        );
        const first = resumed ? oldAsk : expectedAnswer ? newAsk : null;
        const latest =
          expectedAnswer === newAnswer ? newAsk : expectedAnswer === oldAnswer ? oldAsk : null;
        expect({
          newer: queryNew.matches.map(({ id }) => id),
          older: queryOld.matches.map(({ id }) => id),
          truncated: [queryNew.truncated, queryOld.truncated],
          details: details.map((detail) =>
            typeof detail === "string"
              ? detail
              : {
                  id: detail.id,
                  first: detail.initialRequest?.text ?? null,
                  latest: detail.latestRequest?.text ?? null,
                  answer: detail.latestResult?.text ?? null,
                  truncated: detail.truncated,
                  canContinue: detail.canContinue,
                },
          ),
        }).toEqual({
          newer: expectedAnswer === newAnswer ? [ref] : [],
          older: resumed ? [ref] : [],
          truncated: [false, false],
          details: Array.from(
            { length: Number(visible) + Number(expectedAnswer === newAnswer) + Number(resumed) },
            () => ({
              id: ref,
              first,
              latest,
              answer: workbench[0]?.latest?.text ?? null,
              truncated: false,
              canContinue: false,
            }),
          ),
        });
        if (!visible) expect(await describe(ref)).toContain("unavailable");
        for (const [file, original] of originals) expect(readFileSync(file, "utf8")).toBe(original);
      } finally {
        f.done();
      }
    },
  );
});
