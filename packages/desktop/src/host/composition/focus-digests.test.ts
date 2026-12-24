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
} from "@cjhyy/code-shell-pet/browser";
import {
  FOCUS_PROMPT_MAX,
  FOCUS_REPLY_MAX,
  focusSegments,
  type FocusEntry,
} from "./focus-digest-segments.js";
import {
  FOCUS_SCRUB_HEAD,
  FOCUS_TAIL_BYTES,
  focusScrub,
  nativeFocusEntries,
  readFocusDigests,
  type FocusReadNote,
} from "./focus-digests.js";
import { externalSessionReaders } from "./external-session-readers.js";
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
    JSON.stringify({
      capabilityOverrides: { pet: { "externalSessions.visible.claude-code": "off" } },
    }),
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
    writeFileSync(
      file,
      JSON.stringify({
        pet: { externalSessions: { visible: { "claude-code": true, codex: false } } },
      }),
    );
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

/** 250 Claude Code sessions, one every half hour back from now; the oldest is about five days old. */
function backlog(f: ReturnType<typeof fixture>) {
  const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const at = (index: number) => NOW - (250 - index) * 30 * 60_000;
  // Claude Code writes bookkeeping after each reply: a file is always later than its last message.
  const write = (index: number, mtime = at(index) + 400, ...more: unknown[]) =>
    f.claudeFile(
      "-work-app",
      id(index),
      mtime,
      said("user", `任务 ${index}`, at(index) - 60_000),
      said("assistant", `完成 ${index}`, at(index)),
      { type: "system", subtype: "turn_duration", timestamp: iso(at(index) + 400) },
      ...more,
    );
  for (let index = 0; index < 250; index += 1) write(index);
  return { id, at, write };
}

const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, offset) => from + offset);
const tasks = (digests: FocusDigests) =>
  new Set(digests.segments.flatMap((segment) => segment.prompts));
const named = (indexes: readonly number[]) => new Set(indexes.map((index) => `任务 ${index}`));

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
        cwd: segment.cwd,
        prompts: segment.prompts,
        reply: segment.reply,
        state: segment.state,
      })),
    ).toEqual([
      {
        session: "claude:11111111-1111-4111-8111-111111111111",
        project: "app",
        cwd: "/work/app",
        prompts: ["修登录问题"],
        reply: "已修好，token=[REDACTED]",
        state: "done",
      },
      {
        session: "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        project: "phone",
        cwd: "/work/phone",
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
    // Fake data only. Blank lines in a paste become one space in the title.
    const secret = "FAKE-hunter2-correct-horse-battery-staple-000";
    const pasted = (intro: string, value: string, lines = 150) =>
      intro + "\n".repeat(lines) + value;
    const stray = '换成 27" 显示器后配置是：';
    const json = pasted("帮我看看这个配置为什么连不上：", `{"password": "${secret}"}`);
    const jsonTitle = '帮我看看这个配置为什么连不上： {"password":';
    const cut: [first: string, title: string][] = [
      [json, jsonTitle],
      // An escaped quote earlier in the paste does not end its string.
      [
        pasted("改一下：", `{"note": "a \\" b", "password": "${secret}"}`, 140),
        '改一下： {"note": "a \\" b", "password":',
      ],
      [pasted("帮我看看：", `export API_TOKEN="${secret}"`), "帮我看看： export API_TOKEN="],
      [pasted("帮我看看：", `password："${secret}"`), "帮我看看： password："],
      [pasted("帮我看看：", `密码："${secret}"`), "帮我看看： 密码："],
      [pasted("帮我看看：", `{"password" => "${secret}"}`), '帮我看看： {"password" =>'],
      [pasted("帮我看看：", `{"tokens": ["${secret}"]}`), '帮我看看： {"tokens": ['],
      [pasted("帮我看看：", `login("admin", "${secret}")`), '帮我看看： login("admin",'],
      // A stray quote on an earlier line does not make the cut value look closed.
      [pasted(stray, `{"password": "${secret}"}`), `${stray} {"password":`],
      [pasted(stray, `password: "${secret}"`), `${stray} password:`],
      [pasted(stray, `PASSWORD="${secret}"`), `${stray} PASSWORD=`],
    ];
    const filler = "把审批记录页面的筛选和导出整理一下，".repeat(12);
    // A quote right after a word or at the very start is the owner's own text.
    const kept = [
      `修一下 "导出" 按钮：${filler}`,
      `换成 27" 显示器以后布局乱了：${filler}`,
      `日志在 "C:\\Users\\me\\" 下面：${filler}`,
      `"Error: connection refused ${filler}`,
      // Never cut: whatever it holds is whole.
      '报错信息是 message: "connection refused',
    ];
    const id = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    [...cut.map(([first]) => first), ...kept].forEach((first, index) =>
      f.claudeFile(
        "-work-app",
        id(index),
        NOW - HOUR,
        said("user", first, NOW - 2 * HOUR),
        said("assistant", "看到了", NOW - HOUR),
      ),
    );
    const codex = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    f.codexFile(
      codex,
      NOW - HOUR,
      codexSaid("user", json, NOW - 2 * HOUR),
      codexSaid("assistant", "看到了", NOW - HOUR),
    );
    const digests = await f.read();
    const titles = new Map(digests.segments.map((segment) => [segment.session, segment.title]));
    const titleOf = (index: number) => titles.get(`claude:${id(index)}`);
    expect(cut.map((_, index) => titleOf(index))).toEqual(cut.map(([, title]) => title));
    expect(titles.get(`codex:${codex}`)).toBe(jsonTitle);
    expect(kept.map((_, index) => titleOf(cut.length + index))).toEqual(
      kept.map((first) => focusLine(first, FOCUS_LIMITS.sessionTitle)),
    );
    expect([...titles.values()].join("\n")).not.toContain("FAKE-hunter2");
    // The whole message is scrubbed before it is shortened, so the prompt keeps none of a JSON
    // secret either. (Prompts are whole messages: what the redactor does not know stays there.)
    const prompts = (session: string) =>
      digests.segments.find((segment) => segment.session === session)?.prompts;
    expect(JSON.stringify([prompts(`claude:${id(0)}`), prompts(`codex:${codex}`)])).not.toContain(
      "FAKE-hunter2",
    );
  });

  test("only a message's head reaches the redactor; a value the head cuts open is dropped", async () => {
    // Fake data only. Quotes around a long stretch naming token and value made
    // the whole-message scrub take seconds on the history thread.
    const secret = "FAKE-hunter2-correct-horse-battery-staple-000";
    const long = "each token value is checked again here. ".repeat(10_000);
    const paste = `改一下 {"password": "${secret}"} 再看 "日志" ${long} "完"`;
    expect(paste.length).toBeGreaterThan(FOCUS_SCRUB_HEAD * 20);
    const scrubbed = focusScrub(paste);
    expect(scrubbed.length).toBeLessThanOrEqual(FOCUS_SCRUB_HEAD);
    expect(scrubbed.startsWith('改一下 {"password": "[REDACTED]"} 再看 "日志" each token')).toBe(
      true,
    );
    // The head ends inside a value opened after punctuation: none of it is kept.
    expect(focusScrub(`配置 apiKey: "${"k".repeat(FOCUS_SCRUB_HEAD * 2)}"`)).toBe("配置 apiKey: ");
    // A message within the bound is scrubbed whole, as before.
    expect(focusScrub(`{"password": "${secret}"}`)).toBe('{"password": "[REDACTED]"}');

    const f = fixture();
    f.claudeFile(
      "-work-app",
      "00000000-0000-4000-8000-000000000001",
      NOW - HOUR,
      said("user", paste, NOW - 2 * HOUR),
      said("assistant", paste, NOW - HOUR),
    );
    const [segment] = (await f.read()).segments;
    expect(segment!.prompts[0]!.startsWith('改一下 {"password": "[REDACTED]"}')).toBe(true);
    expect(segment!.reply!.startsWith('改一下 {"password": "[REDACTED]"}')).toBe(true);
    expect(JSON.stringify(segment)).not.toContain("FAKE-hunter2");
  });

  test("sessions passed over before discovery take no place; what does not fit is marked", async () => {
    const f = fixture();
    const { id, at } = backlog(f);
    for (let index = 0; index < 3; index += 1)
      f.claudeFile(
        "-work-app",
        `bad+${index}`,
        NOW - 60_000,
        said("user", "引用不合格", NOW - 90_000),
      );
    const claudeOnly = { claude: everywhere, codex: null };
    const newest = range(50, 200);
    // The 200 newest were organized after their last write: the 50 before them are read.
    const organized = await f.read({
      scopes: claudeOnly,
      limit: 1_000,
      seen: Object.fromEntries(newest.map((index) => [`claude:${id(index)}`, at(index) + 5_000])),
    });
    expect(tasks(organized)).toEqual(named(range(0, 50)));
    expect(organized.sources.claude).toEqual({ enabled: true });
    // The same when the 200 newest are marked not to count.
    const ignored = await f.read({
      scopes: claudeOnly,
      limit: 1_000,
      ignored: newest.map((index) => `claude:${id(index)}`),
    });
    expect(tasks(ignored)).toEqual(named(range(0, 50)));
    expect(ignored.sources.claude).toEqual({ enabled: true });
    // Exactly as many changed as one read takes: nothing was left out.
    const full = await f.read({
      scopes: claudeOnly,
      limit: 1_000,
      ignored: range(0, 50).map((index) => `claude:${id(index)}`),
    });
    expect(tasks(full)).toEqual(named(newest));
    expect(full.sources.claude).toEqual({ enabled: true });
    // All 250 changed: the newest 200 are read, and the source says some were left out.
    const crowded = await f.read({ scopes: claudeOnly, limit: 1_000 });
    expect(tasks(crowded)).toEqual(named(newest));
    expect(crowded.sources.claude).toEqual({ enabled: true, truncated: true });
  });

  test("a cold reader reaches older work past 200 idle files with newer bookkeeping", async () => {
    const f = fixture();
    const { id, at, write } = backlog(f);
    const seen = Object.fromEntries(range(50, 200).map((i) => [`claude:${id(i)}`, at(i)]));
    const cold = () =>
      f.read({ seen, scopes: { claude: everywhere, codex: null }, readBefore: new Map() });
    expect(tasks(await cold())).toEqual(named(range(0, 50)));
    // A message written within the same mtime granule must still be read.
    write(200, at(200) + 400, said("user", "追问", at(200) + 300));
    expect(tasks(await cold())).toEqual(new Set([...named(range(0, 50)), "追问"]));
  });

  test("a first read pages past idle Codex rollouts with no messages", async () => {
    const f = fixture();
    for (let i = 0; i < 201; i++) f.codexFile("idle-" + i, NOW - i * 1000);
    f.codexFile("older", NOW - HOUR, codexSaid("user", "older work", NOW - HOUR));
    const read = await f.read({ scopes: { claude: null, codex: everywhere } });
    expect(tasks(read)).toEqual(new Set(["older work"]));
    expect(read.sources.codex).toEqual({ enabled: true });
  });

  test("once the organizer has caught up with a session it takes no place, until the file changes", async () => {
    const f = fixture();
    const { id, write } = backlog(f);
    f.native(
      "s-own",
      NOW - HOUR,
      message("user", "本机会话", NOW - 2 * HOUR),
      message("assistant", [{ type: "text", text: "好" }], NOW - HOUR),
    );
    const notes = new Map<string, FocusReadNote>();
    const seen: Record<string, number> = {};
    const run = async (minutes: number) => {
      const digests = await f.read({
        now: NOW + minutes * 60_000,
        seen: { ...seen },
        limit: 1_000,
        readBefore: notes,
        native: [{ id: "s-own", title: "本机", cwd: "" }],
        scopes: { claude: everywhere, codex: null },
      });
      // What the organizer (08) stores for a saved run: each session's last excerpt time.
      for (const segment of digests.segments)
        seen[segment.session] = Math.max(seen[segment.session] ?? 0, segment.to);
      return digests;
    };
    const readAt = (minutes: number) =>
      [...notes].filter(([, note]) => note.readAt === NOW + minutes * 60_000).map(([ref]) => ref);
    const first = await run(0);
    expect(tasks(first)).toEqual(new Set([...named(range(50, 200)), "本机会话"]));
    expect(first.sources.claude).toEqual({ enabled: true, truncated: true });
    // The 200 just organized are passed over before the bound: the 50 behind them are reached.
    const second = await run(10);
    expect(tasks(second)).toEqual(named(range(0, 50)));
    expect(second.sources.claude).toEqual({ enabled: true });
    // Everything caught up: nothing is even opened.
    const third = await run(20);
    expect(third.segments).toEqual([]);
    expect(readAt(20)).toEqual([]);
    expect(notes.get("codeshell:s-own")?.readAt).toBe(NOW);
    // A new message moves the file's time: that session is read again, and only it.
    write(120, NOW + 24 * 60_000, said("user", "任务 120 的追问", NOW + 24 * 60_000));
    const fourth = await run(30);
    expect(fourth.segments.map((segment) => [segment.session, segment.prompts])).toEqual([
      [`claude:${id(120)}`, ["任务 120 的追问"]],
    ]);
    expect(readAt(30)).toEqual([`claude:${id(120)}`]);
    // A write with no new message (Claude Code's own bookkeeping) is read once, then left.
    write(130, NOW + 34 * 60_000);
    expect((await run(40)).segments).toEqual([]);
    expect(readAt(40)).toEqual([`claude:${id(130)}`]);
    expect((await run(50)).segments).toEqual([]);
    expect(readAt(50)).toEqual([]);
  });

  test("a run the organizer could not save leaves its sessions to be read again", async () => {
    const f = fixture();
    backlog(f);
    const notes = new Map<string, FocusReadNote>();
    // No mark moves between the two reads.
    const read = (minutes: number) =>
      f.read({
        now: NOW + minutes * 60_000,
        limit: 1_000,
        readBefore: notes,
        scopes: { claude: everywhere, codex: null },
      });
    const first = await read(0);
    const again = await read(10);
    expect(tasks(again)).toEqual(named(range(50, 200)));
    expect(tasks(again)).toEqual(tasks(first));
    expect(again.sources.claude).toEqual({ enabled: true, truncated: true });
  });

  test("a session the organizer took only part of is read again for the rest", async () => {
    const f = fixture();
    f.claudeFile(
      "-work-app",
      "11111111-1111-4111-8111-111111111111",
      NOW - HOUR + 400,
      said("user", "昨天的问题", NOW - 26 * HOUR),
      said("assistant", "昨天的回答", NOW - 25 * HOUR),
      said("user", "今天的问题", NOW - 2 * HOUR),
      said("assistant", "今天的回答", NOW - HOUR),
    );
    const notes = new Map<string, FocusReadNote>();
    const seen: Record<string, number> = {};
    // One excerpt fits a run: the organizer saves it, and the mark moves only that far.
    const run = async (minutes: number) => {
      const digests = await f.read({
        now: NOW + minutes * 60_000,
        seen: { ...seen },
        limit: 1,
        readBefore: notes,
        scopes: { claude: everywhere, codex: null },
      });
      for (const segment of digests.segments)
        seen[segment.session] = Math.max(seen[segment.session] ?? 0, segment.to);
      return digests.segments.map((segment) => [segment.day, segment.prompts]);
    };
    expect(await run(0)).toEqual([["2026-12-07", ["昨天的问题"]]]);
    expect(await run(10)).toEqual([["2026-12-08", ["今天的问题"]]]);
    expect(await run(20)).toEqual([]);
  });

  test("a file written within two seconds before a read is read again, though its time has not moved", async () => {
    const f = fixture();
    const claudeId = "11111111-1111-4111-8111-111111111111";
    // Whole-second file times: a reply written just after the read keeps the time it had.
    const second = NOW - 1_000;
    const write = (...replies: [string, number][]) => {
      f.native(
        "s-busy",
        second,
        message("user", "问题", NOW - 5_000),
        ...replies.map(([text, at]) => message("assistant", [{ type: "text", text }], at)),
      );
      f.claudeFile(
        "-work-app",
        claudeId,
        second,
        said("user", "问题", NOW - 5_000),
        ...replies.map(([text, at]) => said("assistant", text, at)),
      );
    };
    const notes = new Map<string, FocusReadNote>();
    const read = (now: number, seen: Record<string, number>) =>
      f.read({
        now,
        seen,
        readBefore: notes,
        native: [{ id: "s-busy", title: "t", cwd: "" }],
        scopes: { claude: everywhere, codex: null },
      });
    write(["先回一段", NOW - 600]);
    const first = await read(NOW - 300, {});
    expect(first.segments.map((segment) => segment.reply)).toEqual(["先回一段", "先回一段"]);
    write(["先回一段", NOW - 600], ["写完的回答", NOW - 100]);
    const marks = Object.fromEntries(
      first.segments.map((segment) => [segment.session, segment.to]),
    );
    const next = await read(NOW + 60_000, marks);
    expect(next.segments.map((segment) => [segment.session, segment.reply])).toEqual([
      [`claude:${claudeId}`, "写完的回答"],
      ["codeshell:s-busy", "写完的回答"],
    ]);
  });

  test("notes about files last written before the window are dropped", async () => {
    const since = NOW - 7 * 24 * HOUR;
    const note = (mtime: number) => ({ mtime, readAt: mtime + 60_000, through: mtime });
    // At since - 2s the time gate already passes the file over, so its note is no use.
    const notes = new Map([
      ["claude:old", note(since - 2_001)],
      ["claude:gated", note(since - 2_000)],
      ["claude:edge", note(since - 1_999)],
    ]);
    await fixture().read({ since, readBefore: notes, scopes: { claude: null, codex: null } });
    expect([...notes.keys()]).toEqual(["claude:edge"]);
  });

  test("a note never hides what a lower mark asks for, as when the log starts over", async () => {
    const f = fixture();
    const claudeId = "11111111-1111-4111-8111-111111111111";
    f.claudeFile(
      "-work-app",
      claudeId,
      NOW - HOUR + 400,
      said("user", "问题", NOW - 2 * HOUR),
      said("assistant", "回答", NOW - HOUR),
    );
    const notes = new Map<string, FocusReadNote>();
    const read = (minutes: number, seen: Record<string, number>) =>
      f.read({
        now: NOW + minutes * 60_000,
        seen,
        readBefore: notes,
        scopes: { claude: everywhere, codex: null },
      });
    // Organized before this worker started: the read finds nothing new.
    expect((await read(0, { [`claude:${claudeId}`]: NOW - HOUR })).segments).toEqual([]);
    const again = await read(10, {});
    expect(again.segments.map((segment) => [segment.prompts, segment.reply])).toEqual([
      [["问题"], "回答"],
    ]);
  });

  test("a caught-up copy of a session does not hide newer messages in its other copy", async () => {
    const f = fixture();
    const id = "11111111-1111-4111-8111-111111111111";
    const ref = `claude:${id}`;
    // Organized up to the fork. Work went on in the old folder; the new one only got bookkeeping.
    const forked = [
      said("user", "问题", NOW - 3 * HOUR),
      said("assistant", "回答", NOW - 2 * HOUR),
    ];
    const later = said("user", "在原目录接着问", NOW - HOUR);
    f.claudeFile("-work-app", id, NOW - HOUR + 400, ...forked, later);
    const bookkeeping = {
      type: "system",
      subtype: "turn_duration",
      timestamp: iso(NOW - HOUR / 2),
    };
    f.claudeFile("-work-app-renamed", id, NOW - HOUR / 2, ...forked, bookkeeping);
    const notes = new Map<string, FocusReadNote>();
    const read = async (minutes: number) =>
      (
        await f.read({
          now: NOW + minutes * 60_000,
          seen: { [ref]: NOW - 2 * HOUR },
          readBefore: notes,
          scopes: { claude: everywhere, codex: null },
        })
      ).segments.map((segment) => [segment.session, segment.prompts]);
    // The newest copy is read first, and has nothing after the mark.
    expect(await read(0)).toEqual([]);
    // Once it is caught up it takes no place, not even its session's: the other copy is read.
    expect(await read(10)).toEqual([[ref, ["在原目录接着问"]]]);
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
    const read = async (mark: number, claudeMark = mark) =>
      (
        await f.read({
          native: [{ id: "s-long", title: "长会话", cwd: "" }],
          scopes: { claude: everywhere, codex: null },
          seen: { "codeshell:s-long": mark, [`claude:${claudeId}`]: claudeMark },
        })
      ).segments.map((segment) => [segment.source, segment.day, segment.partial]);
    /** The time of the first whole line in a file's last FOCUS_TAIL_BYTES, as a tail read sees it. */
    const firstRead = (file: string) => {
      const bytes = readFileSync(file);
      const tail = bytes.subarray(bytes.length - FOCUS_TAIL_BYTES).toString("utf8");
      const line = tail
        .split("\n")
        .slice(1)
        .find((one) => one.trim())!;
      const stamp = (JSON.parse(line) as { timestamp: number | string }).timestamp;
      return typeof stamp === "number" ? stamp : Date.parse(stamp);
    };
    // Both tails begin before the mark: everything after it was read.
    expect(await read(NOW - 20 * HOUR)).toEqual([
      ["claude", "2026-12-08", false],
      ["codeshell", "2026-12-08", false],
    ]);
    // A mark exactly at the first line read: nothing after it is missing.
    const nativeFirst = firstRead(join(f.paths.sessionsDir, "s-long", "transcript.jsonl"));
    const claudeFirst = firstRead(
      join(f.paths.claudeHome, "projects", "-work-app", `${claudeId}.jsonl`),
    );
    expect(await read(nativeFirst, claudeFirst)).toEqual([
      ["claude", "2026-12-07", false],
      ["codeshell", "2026-12-07", false],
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

  test("lines held back as ahead of the read are read once they are not", async () => {
    const f = fixture();
    const claudeId = "11111111-1111-4111-8111-111111111111";
    // The writer's clock runs ahead of this machine's (a synced transcript): the file is older than its lines.
    f.claudeFile(
      "-work-app",
      claudeId,
      NOW - 60_000,
      said("user", "时间超前的问题", NOW + 10 * 60_000),
      said("assistant", "答", NOW + 11 * 60_000),
    );
    const notes = new Map<string, FocusReadNote>();
    const read = async (minutes: number) =>
      (
        await f.read({
          now: NOW + minutes * 60_000,
          readBefore: notes,
          scopes: { claude: everywhere, codex: null },
        })
      ).segments.map((segment) => segment.prompts);
    expect(await read(0)).toEqual([]);
    expect(await read(20)).toEqual([["时间超前的问题"]]);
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
    // The same at the window's start: a file whose time falls just before it is still found.
    const since = NOW - 7 * 24 * HOUR + 300;
    const early = "22222222-2222-4222-8222-222222222222";
    f.claudeFile(
      "-work-app",
      early,
      Math.floor((since + 400) / 1000) * 1000,
      said("user", "窗口开头的问题", since + 400),
    );
    const start = await f.read({ since, scopes: { claude: everywhere, codex: null } });
    expect(start.segments.map((segment) => [segment.session, segment.prompts])).toEqual([
      [`claude:${early}`, ["窗口开头的问题"]],
      [`claude:${claudeId}`, ["问题"]],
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
    expect(await listFocusNativeSessions(list, { since: NOW - 7 * DAY })).toEqual([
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
    const listed = await listFocusNativeSessions(pagesOf(rows), { since });
    expect(listed.map((session) => session.id)).toEqual(rows.slice(0, 7).map((one) => one.id));
    expect(listed.some((session) => session.truncated)).toBe(false);
    const digests = await fixture().read({ native: listed, scopes: { claude: null, codex: null } });
    expect(digests.native).toBeUndefined();
  });

  test("a listing stopped by its page bound marks its last row, and the read reports it", async () => {
    const rows = [row("desk", NOW - HOUR)];
    for (let index = 0; index < 100 * 200 + 50; index += 1)
      rows.push(row(`auto-${index}`, NOW - HOUR - 1 - index, { origin: "automation" }));
    const listed = await listFocusNativeSessions(pagesOf(rows), { since: NOW - 7 * DAY });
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
      readers: externalSessionReaders,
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

  test("every organize read in the worker shares one set of read notes", async () => {
    const notes: unknown[] = [];
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readDigests: async (options) => {
        notes.push(options.readBefore);
        return {
          segments: [],
          left: 0,
          sources: { claude: { enabled: false }, codex: { enabled: false } },
        };
      },
    });
    const work = {
      request: { now: NOW, since: NOW - HOUR, seen: {}, ignored: [], limit: 60 },
      native: [],
    };
    // Before and after the projection reports the project list.
    await activity.digests(work, "/sessions");
    await activity.snapshot({ projectCwds: [] });
    await activity.digests(work, "/sessions");
    expect(notes[0]).toBeInstanceOf(Map);
    expect(notes[1]).toBe(notes[0]);
  });

  test("the next organize run builds on what the last one read", async () => {
    const f = fixture();
    backlog(f);
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readDigests: (options) =>
        readFocusDigests({
          ...options,
          claudeHome: f.paths.claudeHome,
          codexHome: f.paths.codexHome,
          dayOf: utcDay,
        }),
    });
    const seen: Record<string, number> = {};
    const organize = async (minutes: number) => {
      const request = {
        now: NOW + minutes * 60_000,
        since: NOW - 7 * 24 * HOUR,
        seen: { ...seen },
        ignored: [],
        limit: 1_000,
      };
      const digests = await activity.digests({ request, native: [] }, f.paths.sessionsDir);
      for (const segment of digests.segments)
        seen[segment.session] = Math.max(seen[segment.session] ?? 0, segment.to);
      return digests;
    };
    await withClaudeShown(async () => {
      await activity.snapshot({ projectCwds: [] });
      const first = await organize(0);
      expect(tasks(first)).toEqual(named(range(50, 200)));
      expect(first.sources.claude).toEqual({ enabled: true, truncated: true });
      const second = await organize(10);
      expect(tasks(second)).toEqual(named(range(0, 50)));
      expect(second.sources.claude).toEqual({ enabled: true });
    });
  });

  test("an in-flight scan cannot return data after the project hid it", async () => {
    const project = switchedOffProject();
    const gate = Promise.withResolvers<void>();
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readDigests: async () => {
        await gate.promise;
        return {
          segments: [],
          left: 0,
          sources: { claude: { enabled: true }, codex: { enabled: false } },
        };
      },
    });
    const request = { now: NOW, since: NOW - HOUR, seen: {}, ignored: [], limit: 60 };
    await withClaudeShown(async () => {
      await activity.snapshot({ projectCwds: [] });
      const scan = activity.digests({ request, native: [] }, "/sessions");
      await activity.snapshot({ projectCwds: [project] });
      gate.resolve();
      await expect(scan).rejects.toThrow("visibility");
      await expect(activity.digests({ request, native: [] }, "/sessions")).resolves.toMatchObject({
        left: 0,
      });
    });
  });

  test("a revoked scan stops between transcripts and leaves a retry readable", async () => {
    const f = fixture();
    const { id } = backlog(f);
    const permit = new Int32Array(new SharedArrayBuffer(4));
    const notes = new Map<string, FocusReadNote>();
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readSettings: () => ({ pet: { externalSessions: { visible: { "claude-code": true } } } }),
      readDigests: (options) => readFocusDigests({ ...options, ...f.paths, readBefore: notes }),
    });
    const request = { now: NOW, since: NOW - 7 * 24 * HOUR, seen: {}, ignored: [], limit: 60 };
    await activity.snapshot({ projectCwds: [] });
    const scan = activity.digests({ request, native: [] }, f.paths.sessionsDir, permit);
    setImmediate(() => Atomics.store(permit, 0, -1));
    await expect(scan).rejects.toThrow("revoked");
    expect(notes.size).toBeLessThan(200);
    const retry = await activity.digests({ request, native: [] }, f.paths.sessionsDir);
    expect(retry.segments[0]!.session).toBe(`claude:${id(50)}`);
  });

  test("the organize read honours a project's own switch the way the recent list does", async () => {
    const project = switchedOffProject();
    const scopes: unknown[] = [];
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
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
    const known: boolean[] = [];
    const activity = createMimiExternalActivity({
      readers: externalSessionReaders,
      readRecent: async (options) => {
        known.push(options.projectScopeKnown === true);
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
      // The recent reader waits for the project list before discovering sessions.
      await activity.recent({ sinceDays: 7 });
      expect(known).toEqual([false]);
      await activity.snapshot({ projectCwds: [project] });
      await activity.recent({ sinceDays: 7 });
      expect(known).toEqual([false, true]);
      const after = await read();
      expect(after.sources).toEqual({ claude: { enabled: true }, codex: { enabled: false } });
      expect(prompts(after)).toEqual(["别处的会话", "本机会话"]);
    });
  });
});
