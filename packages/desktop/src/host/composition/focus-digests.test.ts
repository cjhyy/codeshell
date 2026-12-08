import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FOCUS_LIMITS,
  FOCUS_SESSION,
  focusLine,
  focusRunBody,
  type FocusDigests,
} from "../../shared/focus-log.js";
import {
  FOCUS_PROMPT_MAX,
  FOCUS_REPLY_MAX,
  focusSegments,
  type FocusEntry,
} from "./focus-digest-segments.js";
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

  test("a secret straddling the cut is removed before the text is shortened", () => {
    const [segment] = focusSegments(
      session,
      [
        entry("user", "长".repeat(FOCUS_PROMPT_MAX - 4) + "SECRET", NOW),
        entry("assistant", "答".repeat(FOCUS_REPLY_MAX - 4) + "SECRET", NOW + 1),
      ],
      { after: 0, dayOf: utcDay, scrub: (text) => text.replaceAll("SECRET", "[REDACTED]") },
    );
    expect(segment!.prompts[0]).not.toContain("SEC");
    expect(segment!.reply).not.toContain("SEC");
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

const iso = (at: number) => new Date(at).toISOString();

/** One Claude Code line: the owner's words or the assistant's text. */
function said(role: "user" | "assistant", text: string, at: number, cwd = "/work/app") {
  return {
    type: role,
    cwd,
    entrypoint: "cli",
    timestamp: iso(at),
    message:
      role === "user"
        ? { role, content: text }
        : { role, stop_reason: "end_turn", content: [{ type: "text", text }] },
  };
}

/** One Codex rollout message line. */
function codexSaid(role: "user" | "assistant", text: string, at: number) {
  return {
    type: "response_item",
    timestamp: iso(at),
    payload: {
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  };
}

/** A project whose own settings switch Claude Code sessions off. */
function switchedOffProject(): string {
  const project = mkdtempSync(join(tmpdir(), "focus-project-"));
  roots.push(project);
  mkdirSync(join(project, ".code-shell"), { recursive: true });
  writeFileSync(
    join(project, ".code-shell", "settings.json"),
    JSON.stringify({ capabilityOverrides: { pet: { showExternalClaudeSessions: "off" } } }),
  );
  return project;
}

/** Claude Code sessions shown globally, in the test runner's own temporary home only. */
async function withClaudeShown(run: () => Promise<void>): Promise<void> {
  const home = process.env.CODE_SHELL_HOME;
  if (!home || !realpathSync(home).startsWith(realpathSync(tmpdir())))
    throw Error(`CODE_SHELL_HOME is not a temporary directory: ${home}`);
  const file = join(home, "settings.json");
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  try {
    writeFileSync(file, JSON.stringify({ pet: { showExternalClaudeSessions: true } }));
    await run();
  } finally {
    if (before === undefined) rmSync(file, { force: true });
    else writeFileSync(file, before);
  }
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
  const claudeFile = (folder: string, id: string, mtime: number, ...records: unknown[]) =>
    write(join(paths.claudeHome, "projects", folder, `${id}.jsonl`), lines(...records), mtime);
  const codexFile = (id: string, mtime: number, ...records: unknown[]) =>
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
        { type: "session_meta", payload: { id, cwd: "/work/phone", originator: "codex_vscode" } },
        ...records,
      ),
      mtime,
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
  return { paths, native, claude, codex, claudeFile, codexFile, read };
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

  test("an external session marked not to count is not read", async () => {
    const f = fixture();
    f.claude("11111111-1111-4111-8111-111111111111", "cli", NOW - 2 * HOUR);
    f.codex("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "codex_vscode", NOW - HOUR);
    const digests = await f.read({
      ignored: [
        "claude:11111111-1111-4111-8111-111111111111",
        "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      ],
    });
    expect(digests.segments).toEqual([]);
  });

  test("a transcript not modified since its mark is not opened, whatever its lines claim", async () => {
    const f = fixture();
    const mark = NOW - 3 * HOUR;
    const claudeId = "11111111-1111-4111-8111-111111111111";
    const codexId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    // Lines stamped after the mark, in files whose time says nothing was written since.
    f.native("s-quiet", mark - HOUR, message("user", "不应读到", NOW - HOUR));
    f.claudeFile("-work-app", claudeId, mark - HOUR, said("user", "不应读到", NOW - HOUR));
    f.codexFile(codexId, mark - HOUR, codexSaid("user", "不应读到", NOW - HOUR));
    const digests = await f.read({
      native: [{ id: "s-quiet", title: "t", cwd: "" }],
      seen: {
        "codeshell:s-quiet": mark,
        [`claude:${claudeId}`]: mark,
        [`codex:${codexId}`]: mark,
      },
    });
    expect(digests.segments).toEqual([]);
  });

  test("a session found twice is read once, so a run never repeats a (session, day)", async () => {
    const f = fixture();
    const id = "11111111-1111-4111-8111-111111111111";
    // One Claude Code session under a project's old and new folder: the newest file is read.
    f.claudeFile(
      "-work-app",
      id,
      NOW - 3 * HOUR,
      said("user", "在旧目录里", NOW - 3 * HOUR - 60_000),
      said("assistant", "好", NOW - 3 * HOUR),
    );
    f.claudeFile(
      "-work-app-renamed",
      id,
      NOW - HOUR,
      said("user", "在新目录里继续", NOW - HOUR - 60_000, "/work/app-renamed"),
      said("assistant", "好", NOW - HOUR, "/work/app-renamed"),
    );
    f.native("s-twice", NOW - HOUR, message("user", "本机会话", NOW - HOUR));
    const row = { id: "s-twice", title: "列了两次", cwd: "" };
    const digests = await f.read({ native: [row, row] });
    expect(digests.segments.map((segment) => [segment.session, segment.prompts])).toEqual([
      [`claude:${id}`, ["在新目录里继续"]],
      ["codeshell:s-twice", ["本机会话"]],
    ]);
    // What the organizer stores from them in one batch is a run the log accepts.
    const records = digests.segments.map((segment) => ({
      session: segment.session,
      day: segment.day,
      item: null,
      text: "做了点事",
      title: segment.title,
      source: segment.source,
      at: segment.to,
    }));
    const run = {
      trigger: "manual",
      by: "api",
      newItems: [],
      records,
      days: [],
      seen: [],
      left: 0,
    };
    expect(() => focusRunBody(run)).not.toThrow();
  });

  test("a title cut inside a quoted value keeps none of it; other long titles stay", async () => {
    const f = fixture();
    // Fake data only: a pasted config whose blank lines become one space in the title.
    const secret = "FAKE-hunter2-correct-horse-battery-staple-000";
    const pasted =
      "帮我看看这个配置为什么连不上：" + "\n".repeat(150) + `{"password": "${secret}"}`;
    const plain = '修一下 "导出" 按钮：' + "把审批记录页面的筛选和导出整理一下，".repeat(12);
    // Short enough to be whole: an unpaired quote here is the owner's own text.
    const inches = '换成 27" 显示器以后，审批页的布局乱了';
    const cut = "claude:11111111-1111-4111-8111-111111111111";
    const kept = "claude:22222222-2222-4222-8222-222222222222";
    const whole = "claude:33333333-3333-4333-8333-333333333333";
    const codex = "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    for (const [ref, first] of [
      [cut, pasted],
      [kept, plain],
      [whole, inches],
    ])
      f.claudeFile(
        "-work-app",
        ref.slice("claude:".length),
        NOW - HOUR,
        said("user", first, NOW - 2 * HOUR),
        said("assistant", "看到了", NOW - HOUR),
      );
    f.codexFile(
      codex.slice("codex:".length),
      NOW - HOUR,
      codexSaid("user", pasted, NOW - 2 * HOUR),
      codexSaid("assistant", "看到了", NOW - HOUR),
    );
    const digests = await f.read();
    const titles = new Map(digests.segments.map((segment) => [segment.session, segment.title]));
    expect(titles.get(cut)).toBe('帮我看看这个配置为什么连不上： {"password":');
    expect(titles.get(codex)).toBe('帮我看看这个配置为什么连不上： {"password":');
    expect(titles.get(kept)).toBe(focusLine(plain, FOCUS_LIMITS.sessionTitle));
    expect(titles.get(whole)).toBe(inches);
    // The whole message is scrubbed before it is shortened, so the prompt keeps none of it either.
    expect(JSON.stringify(digests.segments)).not.toContain("FAKE-hunter2");
  });

  test("sessions passed over before discovery take no place; what does not fit is marked", async () => {
    const f = fixture();
    const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    // Session 0 is the oldest, about five days back; one every half hour after it.
    const at = (index: number) => NOW - (250 - index) * 30 * 60_000;
    for (let index = 0; index < 250; index += 1)
      f.claudeFile(
        "-work-app",
        id(index),
        at(index),
        said("user", `任务 ${index}`, at(index) - 60_000),
        said("assistant", `完成 ${index}`, at(index)),
      );
    for (let index = 0; index < 3; index += 1)
      f.claudeFile(
        "-work-app",
        `bad+${index}`,
        NOW - 60_000,
        said("user", "引用不合格", NOW - 90_000),
      );
    const tasks = (digests: FocusDigests) =>
      new Set(digests.segments.flatMap((segment) => segment.prompts));
    const range = (from: number, count: number) =>
      Array.from({ length: count }, (_, offset) => from + offset);
    const claudeOnly = { claude: everywhere, codex: null };
    const newest = range(50, 200);
    const oldest = new Set(range(0, 50).map((index) => `任务 ${index}`));
    // The 200 newest were organized after their last write: the 50 before them are read.
    const organized = await f.read({
      scopes: claudeOnly,
      limit: 1_000,
      seen: Object.fromEntries(newest.map((index) => [`claude:${id(index)}`, at(index) + 5_000])),
    });
    expect(tasks(organized)).toEqual(oldest);
    expect(organized.sources.claude).toEqual({ enabled: true });
    // The same when the 200 newest are marked not to count.
    const ignored = await f.read({
      scopes: claudeOnly,
      limit: 1_000,
      ignored: newest.map((index) => `claude:${id(index)}`),
    });
    expect(tasks(ignored)).toEqual(oldest);
    expect(ignored.sources.claude).toEqual({ enabled: true });
    // All 250 changed: the newest 200 are read, and the source says some were left out.
    const crowded = await f.read({ scopes: claudeOnly, limit: 1_000 });
    expect(tasks(crowded)).toEqual(new Set(newest.map((index) => `任务 ${index}`)));
    expect(crowded.sources.claude).toEqual({ enabled: true, truncated: true });
  });

  test("a long transcript is partial only when its tail does not reach the mark", async () => {
    const f = fixture();
    const claudeId = "11111111-1111-4111-8111-111111111111";
    const count = Math.ceil((3 * FOCUS_TAIL_BYTES) / 4096);
    // Three megabytes of tool output from two days ago, organized long since.
    const filler = Array.from({ length: count }, (_, index) => ({
      id: `t${index}`,
      type: "tool_result",
      timestamp: NOW - 48 * HOUR + index,
      data: { result: "x".repeat(4000) },
    }));
    f.native(
      "s-long",
      NOW - HOUR,
      ...filler,
      message("assistant", [{ type: "text", text: "昨天的回答" }], NOW - 20 * HOUR),
      message("user", "新的问题", NOW - 2 * HOUR),
      message("assistant", [{ type: "text", text: "新的回答" }], NOW - HOUR),
    );
    f.claudeFile(
      "-work-app",
      claudeId,
      NOW - HOUR,
      said("user", "很早的问题", NOW - 50 * HOUR),
      ...filler.map((line) => ({
        type: "system",
        timestamp: iso(line.timestamp),
        content: "x".repeat(4000),
      })),
      said("assistant", "昨天的回答", NOW - 20 * HOUR),
      said("user", "新的问题", NOW - 2 * HOUR),
      said("assistant", "新的回答", NOW - HOUR),
    );
    const read = async (mark: number) =>
      (
        await f.read({
          native: [{ id: "s-long", title: "长会话", cwd: "" }],
          scopes: { claude: everywhere, codex: null },
          seen: { "codeshell:s-long": mark, [`claude:${claudeId}`]: mark },
        })
      ).segments.map((segment) => [segment.source, segment.day, segment.partial]);
    // Both tails begin before the mark: everything after it was read.
    expect(await read(NOW - 20 * HOUR)).toEqual([
      ["claude", "2026-12-08", false],
      ["codeshell", "2026-12-08", false],
    ]);
    // A mark older than either tail: the first day read may be missing its start.
    expect(await read(NOW - 49 * HOUR)).toEqual([
      ["claude", "2026-12-07", true],
      ["codeshell", "2026-12-07", true],
      ["claude", "2026-12-08", false],
      ["codeshell", "2026-12-08", false],
    ]);
  });

  test("reading many external sessions lets the worker's other requests in between", async () => {
    const f = fixture();
    for (let index = 0; index < 5; index += 1)
      f.claudeFile(
        "-work-app",
        `00000000-0000-4000-8000-00000000000${index}`,
        NOW - HOUR,
        said("user", `任务 ${index}`, NOW - 2 * HOUR),
      );
    let turns = 0;
    let reading = true;
    const turn = () => {
      if (!reading) return;
      turns += 1;
      setImmediate(turn);
    };
    setImmediate(turn);
    const digests = await f.read({ scopes: { claude: everywhere, codex: null } });
    reading = false;
    expect(digests.segments).toHaveLength(5);
    expect(turns).toBeGreaterThanOrEqual(4);
  });

  test("a line stamped ahead of the read does not count, so it cannot hide later work", async () => {
    const f = fixture();
    f.native(
      "s-clock",
      NOW - HOUR,
      message("user", "正常的问题", NOW - 2 * HOUR),
      message("assistant", [{ type: "text", text: "几分钟内的时钟误差" }], NOW + 4 * 60_000),
      message(
        "assistant",
        [{ type: "text", text: "时钟错乱时写下的回答" }],
        NOW + 3 * 365 * 24 * HOUR,
      ),
    );
    const digests = await f.read({
      native: [{ id: "s-clock", title: "t", cwd: "" }],
      scopes: { claude: null, codex: null },
    });
    expect(digests.segments.map((segment) => [segment.day, segment.reply, segment.to])).toEqual([
      ["2026-12-08", "几分钟内的时钟误差", NOW + 4 * 60_000],
    ]);
  });

  test("on a clock of whole seconds, a reply in the mark's own second is still read", async () => {
    const f = fixture();
    const claudeId = "11111111-1111-4111-8111-111111111111";
    const mark = NOW - 60_000 + 300;
    // HFS+, ext3 and some network shares keep whole seconds: the file looks older than its last line.
    const second = Math.floor((mark + 400) / 1000) * 1000;
    f.native(
      "s-coarse",
      second,
      message("user", "问题", mark - 5_000),
      message("assistant", [{ type: "text", text: "第一段回答" }], mark),
      message("assistant", [{ type: "text", text: "同一秒内的最终回答" }], mark + 400),
    );
    f.claudeFile(
      "-work-app",
      claudeId,
      second,
      said("user", "问题", mark - 5_000),
      said("assistant", "第一段回答", mark),
      said("assistant", "同一秒内的最终回答", mark + 400),
    );
    const digests = await f.read({
      native: [{ id: "s-coarse", title: "t", cwd: "" }],
      scopes: { claude: everywhere, codex: null },
      seen: { "codeshell:s-coarse": mark, [`claude:${claudeId}`]: mark },
    });
    expect(
      digests.segments.map((segment) => [segment.session, segment.prompts, segment.reply]),
    ).toEqual([
      [`claude:${claudeId}`, [], "同一秒内的最终回答"],
      ["codeshell:s-coarse", [], "同一秒内的最终回答"],
    ]);
  });

  test("a Host correction written as an assistant message is not the day's reply", async () => {
    const f = fixture();
    f.native(
      "s-checked",
      NOW - HOUR,
      message("user", "把配置推到线上", NOW - 3 * HOUR),
      message("assistant", [{ type: "text", text: "已经推上去了" }], NOW - 2 * HOUR),
      message("assistant", "外部写操作尚未通过独立回读验证，任务未标记完成。", NOW - HOUR, {
        authority: "system",
      }),
    );
    const digests = await f.read({
      native: [{ id: "s-checked", title: "t", cwd: "" }],
      scopes: { claude: null, codex: null },
    });
    expect(digests.segments.map((segment) => [segment.prompts, segment.reply])).toEqual([
      [["把配置推到线上"], "已经推上去了"],
    ]);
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

  /** The index's pages, newest directory first; the cursor is an offset here. */
  const pagesOf = (rows: ReturnType<typeof row>[]) => {
    const sorted = [...rows].sort((a, b) => b.updatedAt - a.updatedAt);
    return async ({ limit, cursor }: { limit: number; cursor?: string }) => {
      const start = cursor ? Number(cursor) : 0;
      const next = start + limit < sorted.length ? String(start + limit) : null;
      return { sessions: sorted.slice(start, start + limit), nextCursor: next } as never;
    };
  };

  test("automation runs every few minutes do not hide older desktop sessions in the window", async () => {
    const since = NOW - 7 * DAY;
    const rows = Array.from({ length: 7 }, (_, index) =>
      row(`desk-${index + 1}`, NOW - (index + 1) * DAY + 1234),
    );
    for (let at = NOW; at > since - DAY; at -= 5 * 60_000)
      rows.push(row(`auto-${at}`, at, { origin: "automation" }));
    const listed = await listFocusNativeSessions(pagesOf(rows), since);
    expect(listed.map((session) => session.id)).toEqual(rows.slice(0, 7).map((one) => one.id));
    expect(listed.some((session) => session.truncated)).toBe(false);
    const digests = await fixture().read({ native: listed, scopes: { claude: null, codex: null } });
    expect(digests.native).toBeUndefined();
  });

  test("a listing stopped by its page bound marks its last row, and the read reports it", async () => {
    const rows = [row("desk", NOW - HOUR)];
    for (let index = 0; index < 100 * 200 + 50; index += 1)
      rows.push(row(`auto-${index}`, NOW - HOUR - 1 - index, { origin: "automation" }));
    const listed = await listFocusNativeSessions(pagesOf(rows), NOW - 7 * DAY);
    expect(listed).toEqual([
      { id: "desk", title: "标题 desk", cwd: "/work/codeshell", truncated: true },
    ]);
    const digests = await fixture().read({ native: listed, scopes: { claude: null, codex: null } });
    expect(digests.native).toEqual({ truncated: true });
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

  test("the organize read honours a project's own switch the way the recent list does", async () => {
    const project = switchedOffProject();
    const scopes: unknown[] = [];
    const activity = createMimiExternalActivity({
      readRecent: async (options) => {
        scopes.push(options.scopes);
        return { sessions: [] } as never;
      },
      readDigests: async (options) => {
        scopes.push(options.scopes);
        return {
          segments: [],
          left: 0,
          sources: { claude: { enabled: true }, codex: { enabled: false } },
        };
      },
    });
    const request = { now: NOW, since: NOW - HOUR, seen: {}, ignored: [], limit: 60 };
    await withClaudeShown(async () => {
      await activity.snapshot({ projectCwds: [project] });
      await activity.recent({ sinceDays: 7 });
      await activity.digests({ request, native: [] }, "/sessions");
    });
    expect(scopes[0]).toEqual({
      claude: { includeUnregistered: true, projectRoots: [{ cwd: project, enabled: false }] },
      codex: null,
    });
    expect(scopes[1]).toEqual(scopes[0]);
  });

  test("until the projection reports the project list, no external session is read", async () => {
    const f = fixture();
    const project = switchedOffProject();
    f.claudeFile(
      "-switched-off",
      "11111111-1111-4111-8111-111111111111",
      NOW - HOUR,
      said("user", "这个项目关掉了外部会话", NOW - 2 * HOUR, project),
    );
    f.claudeFile(
      "-elsewhere",
      "22222222-2222-4222-8222-222222222222",
      NOW - HOUR,
      said("user", "别处的会话", NOW - 2 * HOUR, "/work/elsewhere"),
    );
    f.native("s-own", NOW - HOUR, message("user", "本机会话", NOW - HOUR));
    const recentScopes: unknown[] = [];
    const activity = createMimiExternalActivity({
      readRecent: async (options) => {
        recentScopes.push(options.scopes);
        return { sessions: [] } as never;
      },
      readDigests: (options) =>
        readFocusDigests({
          ...options,
          claudeHome: f.paths.claudeHome,
          codexHome: f.paths.codexHome,
          dayOf: utcDay,
        }),
    });
    const work = {
      request: { now: NOW, since: NOW - 7 * 24 * HOUR, seen: {}, ignored: [], limit: 60 },
      native: [{ id: "s-own", title: "本机", cwd: "" }],
    };
    const read = () => activity.digests(work, f.paths.sessionsDir);
    const prompts = (digests: FocusDigests) => digests.segments.map((one) => one.prompts[0]);
    const waiting = { enabled: true, error: "project list not loaded" };
    await withClaudeShown(async () => {
      const before = await read();
      expect(before.sources).toEqual({ claude: waiting, codex: waiting });
      expect(prompts(before)).toEqual(["本机会话"]);
      // A refresh that carries no list (activity changed) does not count as one.
      await activity.snapshot({});
      expect((await read()).sources).toEqual({ claude: waiting, codex: waiting });
      // The recent list keeps reading under the global switch meanwhile.
      await activity.recent({ sinceDays: 7 });
      expect(recentScopes).toEqual([
        { claude: { includeUnregistered: true, projectRoots: [] }, codex: null },
      ]);
      await activity.snapshot({ projectCwds: [project] });
      const after = await read();
      expect(after.sources).toEqual({ claude: { enabled: true }, codex: { enabled: false } });
      expect(prompts(after)).toEqual(["别处的会话", "本机会话"]);
    });
  });
});
