import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOCUS_SESSION } from "../../shared/focus-log.js";
import { focusSegments, type FocusEntry } from "./focus-digest-segments.js";
import { FOCUS_TAIL_BYTES, nativeFocusEntries, readFocusDigests } from "./focus-digests.js";
import { listFocusNativeSessions } from "./focus-native-sessions.js";
import { createMimiExternalActivity } from "./mimi-external-activity.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-12-08T12:00:00Z");
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const everywhere = { includeUnregistered: true, projectRoots: [] };
const session = {
  session: "claude:s1",
  source: "claude" as const,
  title: "审批记录看不到",
  project: "codeshell",
  state: "running" as const,
  partial: true,
};

function entry(role: FocusEntry["role"], text: string, at: number): FocusEntry {
  return { role, text, at };
}

describe("focusSegments", () => {
  test("only activity after the mark is kept, one segment per local day", () => {
    const entries = [
      entry("user", "昨天的问题", NOW - 30 * HOUR),
      entry("assistant", "昨天的回答", NOW - 29 * HOUR),
      entry("user", "今天的问题", NOW - 2 * HOUR),
      entry("assistant", "中间的回答", NOW - 2 * HOUR + 1),
      entry("assistant", "最后的回答", NOW - HOUR),
    ];
    const all = focusSegments(session, entries, { after: 0, dayOf: utcDay });
    expect(all).toEqual([
      {
        session: "claude:s1",
        source: "claude",
        day: "2026-12-07",
        title: "审批记录看不到",
        project: "codeshell",
        prompts: ["昨天的问题"],
        reply: "昨天的回答",
        state: "unknown",
        partial: true,
        from: NOW - 30 * HOUR,
        to: NOW - 29 * HOUR,
      },
      {
        session: "claude:s1",
        source: "claude",
        day: "2026-12-08",
        title: "审批记录看不到",
        project: "codeshell",
        prompts: ["今天的问题"],
        reply: "最后的回答",
        state: "running",
        partial: false,
        from: NOW - 2 * HOUR,
        to: NOW - HOUR,
      },
    ]);
    const fresh = focusSegments(session, entries, { after: NOW - 2 * HOUR, dayOf: utcDay });
    expect(fresh.map((segment) => [segment.day, segment.prompts, segment.reply])).toEqual([
      ["2026-12-08", [], "最后的回答"],
    ]);
    expect(focusSegments(session, entries, { after: NOW, dayOf: utcDay })).toEqual([]);
  });

  test("the day follows the owner's clock, not UTC", () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = "Asia/Shanghai";
      const lateEvening = Date.parse("2026-12-07T15:59:00Z"); // 23:59 in Shanghai
      const days = focusSegments(
        session,
        [entry("user", "睡前", lateEvening), entry("user", "过了零点", lateEvening + 2 * 60_000)],
        { after: 0 },
      ).map((segment) => segment.day);
      expect(days).toEqual(["2026-12-07", "2026-12-08"]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  test("texts are scrubbed, bounded, and long days keep the first and last requests", () => {
    const entries = [
      ...Array.from({ length: 7 }, (_, index) => entry("user", `第 ${index + 1} 条`, NOW + index)),
      entry("assistant", "答".repeat(900), NOW + 10),
    ];
    const [segment] = focusSegments(
      { ...session, title: "带 SECRET 的标题" },
      [...entries, entry("user", "长".repeat(500) + " SECRET", NOW + 20)],
      { after: 0, dayOf: utcDay, scrub: (text) => text.replaceAll("SECRET", "[REDACTED]") },
    );
    expect(segment!.title).toBe("带 [REDACTED] 的标题");
    expect(segment!.prompts.slice(0, 3)).toEqual(["第 1 条", "第 2 条", "第 7 条"]);
    expect(segment!.prompts[3]).toHaveLength(240);
    expect(segment!.reply).toHaveLength(600);
    // The secret sat past the cut: it was removed before the text was shortened.
    const [short] = focusSegments(session, [entry("user", "SECRET 在前面", NOW)], {
      after: 0,
      dayOf: utcDay,
      scrub: (text) => text.replaceAll("SECRET", "[REDACTED]"),
    });
    expect(short!.prompts).toEqual(["[REDACTED] 在前面"]);
  });
});

function lines(...records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function write(file: string, content: string, mtime: number): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, mtime / 1000, mtime / 1000);
}

function message(role: string, content: unknown, at: number, extra: object = {}) {
  return {
    id: `e${at}`,
    type: "message",
    timestamp: at,
    turnNumber: 1,
    data: { role, content, ...extra },
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "focus-digests-"));
  roots.push(root);
  const paths = {
    sessionsDir: join(root, "sessions"),
    claudeHome: join(root, "claude"),
    codexHome: join(root, "codex"),
  };
  const native = (id: string, mtime: number, ...events: unknown[]) =>
    write(join(paths.sessionsDir, id, "transcript.jsonl"), lines(...events), mtime);
  const claude = (id: string, entrypoint: string, at: number) =>
    write(
      join(paths.claudeHome, "projects", "-work-app", `${id}.jsonl`),
      lines(
        {
          type: "user",
          cwd: "/work/app",
          sessionId: id,
          entrypoint,
          timestamp: new Date(at - 60_000).toISOString(),
          message: { role: "user", content: "修登录问题" },
        },
        {
          type: "assistant",
          cwd: "/work/app",
          isSidechain: true,
          timestamp: new Date(at - 30_000).toISOString(),
          message: { role: "assistant", content: [{ type: "text", text: "子代理的话" }] },
        },
        {
          type: "assistant",
          cwd: "/work/app",
          sessionId: id,
          entrypoint,
          timestamp: new Date(at).toISOString(),
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "已修好，token=abcdefgh12345678" }],
          },
        },
      ),
      at,
    );
  const codex = (id: string, originator: string, at: number) =>
    write(
      join(
        paths.codexHome,
        "sessions",
        "2026",
        "12",
        "08",
        `rollout-2026-12-08T10-00-00-${id}.jsonl`,
      ),
      lines(
        { type: "session_meta", payload: { id, cwd: "/work/phone", originator, source: "vscode" } },
        {
          type: "response_item",
          timestamp: new Date(at - 60_000).toISOString(),
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "附件上传失败后重试" }],
          },
        },
        {
          type: "response_item",
          timestamp: new Date(at).toISOString(),
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "加了重试。" }],
          },
        },
      ),
      at,
    );
  const read = (patch: Partial<Parameters<typeof readFocusDigests>[0]> = {}) =>
    readFocusDigests({
      now: NOW,
      since: NOW - 7 * 24 * HOUR,
      seen: {},
      ignored: [],
      limit: 60,
      native: [],
      scopes: { claude: everywhere, codex: everywhere },
      dayOf: utcDay,
      ...paths,
      ...patch,
    });
  return { paths, native, claude, codex, read };
}

describe("readFocusDigests", () => {
  test("CodeShell sessions give the owner's requests and the assistant's text only", async () => {
    const f = fixture();
    f.native(
      "s-native",
      NOW - HOUR,
      message("user", "把按钮改成蓝色", NOW - 3 * HOUR),
      message("user", "系统提醒", NOW - 3 * HOUR + 1, { injected: true }),
      message("user", "子代理的任务书", NOW - 3 * HOUR + 2, { authority: "delegation" }),
      { id: "t", type: "tool_result", timestamp: NOW - 2 * HOUR, data: { content: "ls 输出" } },
      message("assistant", [{ type: "text", text: "改好了" }], NOW - HOUR),
    );
    const digests = await f.read({
      native: [{ id: "s-native", title: "按钮颜色", cwd: "/work/web", status: "completed" }],
      scopes: { claude: null, codex: null },
    });
    expect(digests.sources).toEqual({ claude: { enabled: false }, codex: { enabled: false } });
    expect(digests.segments).toEqual([
      {
        session: "codeshell:s-native",
        source: "codeshell",
        day: "2026-12-08",
        title: "按钮颜色",
        project: "web",
        prompts: ["把按钮改成蓝色"],
        reply: "改好了",
        state: "done",
        partial: false,
        from: NOW - 3 * HOUR,
        to: NOW - HOUR,
      },
    ]);
    expect(nativeFocusEntries([message("user", "", 5, { displayText: "界面上显示的话" })])).toEqual(
      [{ role: "user", text: "界面上显示的话", at: 5 }],
    );
  });

  test("a session with nothing after its mark, or marked not to count, is not read", async () => {
    const f = fixture();
    f.native("s-old", NOW - 5 * HOUR, message("user", "旧的", NOW - 5 * HOUR));
    f.native("s-skip", NOW - HOUR, message("user", "不计入的", NOW - HOUR));
    f.native(
      "s-more",
      NOW - HOUR,
      message("user", "旧的", NOW - 5 * HOUR),
      message("user", "新的", NOW - HOUR),
    );
    const row = (id: string) => ({ id, title: id, cwd: "" });
    const digests = await f.read({
      native: [row("s-old"), row("s-skip"), row("s-more"), row("s-missing")],
      scopes: { claude: null, codex: null },
      seen: { "codeshell:s-old": NOW - 5 * HOUR, "codeshell:s-more": NOW - 5 * HOUR },
      ignored: ["codeshell:s-skip"],
    });
    expect(digests.segments.map((segment) => [segment.session, segment.prompts])).toEqual([
      ["codeshell:s-more", ["新的"]],
    ]);
  });

  test("Claude Code and Codex sessions are read with the recent-sessions filters", async () => {
    const f = fixture();
    f.claude("11111111-1111-4111-8111-111111111111", "cli", NOW - 2 * HOUR);
    f.claude("22222222-2222-4222-8222-222222222222", "sdk-cli", NOW - 2 * HOUR);
    f.codex("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "codex_vscode", NOW - HOUR);
    f.codex("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "codeshell", NOW - HOUR);
    f.codex("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "codex_exec", NOW - HOUR);
    const digests = await f.read();
    expect(digests.sources).toEqual({ claude: { enabled: true }, codex: { enabled: true } });
    expect(
      digests.segments.map((segment) => ({
        session: segment.session,
        project: segment.project,
        prompts: segment.prompts,
        reply: segment.reply,
        state: segment.state,
      })),
    ).toEqual([
      {
        session: "claude:11111111-1111-4111-8111-111111111111",
        project: "app",
        prompts: ["修登录问题"],
        reply: "已修好，token=[REDACTED]",
        state: "done",
      },
      {
        session: "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        project: "phone",
        prompts: ["附件上传失败后重试"],
        reply: "加了重试。",
        state: "unknown",
      },
    ]);
    const off = await f.read({ scopes: { claude: null, codex: everywhere } });
    expect(off.segments.map((segment) => segment.source)).toEqual(["codex"]);
  });

  test("segments come oldest first, and what does not fit is counted", async () => {
    const f = fixture();
    f.native(
      "s-a",
      NOW - HOUR,
      message("user", "前天", NOW - 50 * HOUR),
      message("user", "今天", NOW - HOUR),
    );
    f.native("s-b", NOW - 2 * HOUR, message("user", "昨天", NOW - 26 * HOUR));
    const native = ["s-a", "s-b"].map((id) => ({ id, title: id, cwd: "" }));
    const digests = await f.read({ native, scopes: { claude: null, codex: null }, limit: 2 });
    expect(digests.segments.map((segment) => [segment.day, segment.session])).toEqual([
      ["2026-12-06", "codeshell:s-a"],
      ["2026-12-07", "codeshell:s-b"],
    ]);
    expect(digests.left).toBe(1);
  });

  test("a tail that starts inside the file is marked partial", async () => {
    const f = fixture();
    const filler = message("assistant", "x".repeat(4096), NOW - 4 * HOUR);
    const count = Math.ceil(FOCUS_TAIL_BYTES / 4096) + 8;
    f.native(
      "s-big",
      NOW - HOUR,
      ...Array(count).fill(filler),
      message("user", "最后一句", NOW - HOUR),
    );
    const digests = await f.read({
      native: [{ id: "s-big", title: "大会话", cwd: "" }],
      scopes: { claude: null, codex: null },
    });
    expect(digests.segments).toHaveLength(1);
    expect(digests.segments[0]).toMatchObject({ partial: true, prompts: ["最后一句"] });
  });

  test("a session whose reference the log would reject is skipped, the rest still read", async () => {
    const f = fixture();
    const good = "11111111-1111-4111-8111-111111111111";
    f.claude(good, "cli", NOW - 2 * HOUR);
    f.claude("c".repeat(129), "cli", NOW - 2 * HOUR);
    f.claude("has+plus", "cli", NOW - 2 * HOUR);
    f.codex("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "codex_vscode", NOW - HOUR);
    f.codex("x".repeat(129), "codex_vscode", NOW - HOUR);
    f.codex("bad:id", "codex_vscode", NOW - HOUR);
    f.native("ok", NOW - HOUR, message("user", "好的", NOW - HOUR));
    const native = ["ok", "a b", "n".repeat(129)].map((id) => ({ id, title: id, cwd: "" }));
    const digests = await f.read({ native });
    expect(digests.segments.map((segment) => segment.session).sort()).toEqual([
      "claude:" + good,
      "codeshell:ok",
      "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);
  });

  test("odd timestamps never produce a segment time the log would reject", async () => {
    const f = fixture();
    const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    f.native(
      id,
      NOW - HOUR,
      message("user", "小数时间", 1765000000000.7),
      message("user", "超范围时间", Number.MAX_SAFE_INTEGER * 4),
      message("user", "负数时间", -5),
      message("assistant", [{ type: "text", text: "正常" }], NOW - HOUR),
    );
    const digests = await f.read({
      native: [{ id, title: "怪时间", cwd: "" }],
      scopes: { claude: null, codex: null },
      since: 0,
    });
    const prompts = digests.segments.flatMap((segment) => segment.prompts);
    expect(prompts).toContain("小数时间");
    expect(prompts).not.toContain("超范围时间");
    expect(prompts).not.toContain("负数时间");
    const [first] = digests.segments;
    expect(first!.from).toBe(1765000000000);
    for (const segment of digests.segments) {
      expect(FOCUS_SESSION.test(segment.session)).toBe(true);
      expect(Number.isSafeInteger(segment.from) && segment.from >= 0).toBe(true);
      expect(Number.isSafeInteger(segment.to) && segment.to >= 0).toBe(true);
    }
  });

  test("every segment of a mixed read passes the log's own reference and time checks", async () => {
    const f = fixture();
    f.claude("11111111-1111-4111-8111-111111111111", "cli", NOW - 2 * HOUR);
    f.codex("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "codex_vscode", NOW - HOUR);
    f.native("ok", NOW - HOUR, message("user", "好的", NOW - HOUR));
    const digests = await f.read({ native: [{ id: "ok", title: "ok", cwd: "" }] });
    expect(digests.segments).toHaveLength(3);
    for (const segment of digests.segments) {
      expect(FOCUS_SESSION.test(segment.session)).toBe(true);
      expect(Number.isSafeInteger(segment.from) && segment.from >= 0).toBe(true);
      expect(Number.isSafeInteger(segment.to) && segment.to >= 0).toBe(true);
    }
  });
});

describe("which CodeShell sessions are the owner's own work", () => {
  const DAY = 24 * HOUR;
  const row = (id: string, updatedAt: number, patch: Record<string, unknown> = {}) => ({
    id,
    engineSessionId: id,
    cwd: "/work/codeshell",
    title: `标题 ${id}`,
    updatedAt,
    origin: "desktop" as const,
    ...patch,
  });

  test("desktop root sessions only, archived ones included, newest first until too old", async () => {
    const asked: unknown[] = [];
    const pages = [
      {
        sessions: [
          row("a", NOW - HOUR, { status: "active" }),
          row("cron", NOW - 2 * HOUR, { origin: "automation" }),
          row("child", NOW - 3 * HOUR, { parentSessionId: "a" }),
          row("sub", NOW - 3 * HOUR, { origin: "subagent" }),
          row("archived", NOW - 4 * HOUR, { archivedAt: NOW - HOUR }),
        ],
        nextCursor: "v1:1:archived",
      },
      {
        // Within a day before the window: a turn still running may have written since.
        sessions: [row("edge", NOW - 7 * DAY - HOUR), row("old", NOW - 9 * DAY), row("older", 0)],
        nextCursor: "v1:1:older",
      },
      { sessions: [row("never-read", NOW)], nextCursor: null },
    ];
    const list = async (options: unknown) => {
      asked.push(options);
      return pages[asked.length - 1]! as never;
    };
    expect(await listFocusNativeSessions(list, NOW - 7 * DAY)).toEqual([
      { id: "a", title: "标题 a", cwd: "/work/codeshell", status: "active" },
      { id: "archived", title: "标题 archived", cwd: "/work/codeshell" },
      { id: "edge", title: "标题 edge", cwd: "/work/codeshell" },
    ]);
    expect(asked).toEqual([
      { limit: 200, includeArchived: true },
      { limit: 200, includeArchived: true, cursor: "v1:1:archived" },
    ]);
  });
});

describe("the organize read in the history worker", () => {
  test("sees exactly the external sessions the workbench's recent list sees", async () => {
    const scopes: unknown[] = [];
    const digests: unknown[] = [];
    const activity = createMimiExternalActivity({
      readRecent: async (options) => {
        scopes.push(options.scopes);
        return { sessions: [] } as never;
      },
      readDigests: async (options) => {
        scopes.push(options.scopes);
        digests.push(options);
        return {
          segments: [],
          left: 0,
          sources: { claude: { enabled: false }, codex: { enabled: false } },
        };
      },
    });
    await activity.snapshot({ projectCwds: ["/work/codeshell"] });
    await activity.recent({ sinceDays: 7 });
    const request = { now: NOW, since: NOW - HOUR, seen: {}, ignored: [], limit: 60 };
    const native = [{ id: "a", title: "标题", cwd: "/work/codeshell" }];
    await activity.digests({ request, native }, "/sessions");
    expect(scopes[1]).toEqual(scopes[0]);
    expect(digests[0]).toMatchObject({ ...request, native, sessionsDir: "/sessions" });
  });
});
