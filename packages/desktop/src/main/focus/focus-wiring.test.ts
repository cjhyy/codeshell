import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import type { FocusSegment } from "@cjhyy/code-shell-pet/browser";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
import { focusLeaseOwner } from "./focus-organize.js";
import { createDesktopFocus, focusModels } from "./focus-wiring.js";
import { WEEK_SYSTEM_PROMPT } from "./focus-week-prompt.js";

const DAY = "2026-12-08";
const T0 = Date.UTC(2026, 11, 8, 4);
const ANSWER = JSON.stringify({
  newItems: [{ key: "n1", title: "0.12 发版" }],
  records: [{ ref: "s1", item: "n1", text: "核对了发版清单" }],
  days: [{ day: DAY, text: "收尾 0.12 发版" }],
});
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const segment: FocusSegment = {
  session: "codeshell:native-1",
  source: "codeshell",
  day: DAY,
  title: "发版检查",
  prompts: ["核对 0.12 发版清单"],
  reply: "清单核对完",
  state: "done",
  partial: false,
  from: T0,
  to: T0 + 60_000,
};

/** Desktop log lines containing `match`, once `count` of them were written (the logger writes asynchronously). */
async function logged(match: string, count: number) {
  const dir = join(process.env.CODE_SHELL_HOME!, "logs", "desktop");
  let lines: Array<{ msg: string; source?: string; error?: string }> = [];
  // The logger writes through a stream; a loaded CI runner can take a while to flush it.
  for (let tries = 0; tries < 250 && lines.length < count; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    lines = readdirSync(dir)
      .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
      .filter((line) => line.includes(match))
      .map((line) => JSON.parse(line));
  }
  return lines;
}

/** Mimi on Claude Code: Focus asks through a hidden external question. */
function setup(
  options: {
    runtime?: boolean;
    digests?: object;
    reportProjects?: () => Promise<void>;
    leaseOwner?: string;
    /** What the external model answers, one per question; the organize answer after these. */
    answers?: string[];
    /** More settings beside Mimi's external model. */
    settings?: object;
    /** Stands in for each question's settings read. */
    readSettings?: () => ReturnType<SettingsManager["get"]>;
  } = {},
) {
  const answers = [...(options.answers ?? [])];
  const home = mkdtempSync(join(tmpdir(), "focus-wiring-"));
  const restore = setTestHome(home);
  cleanups.push(() => rmSync(home, { recursive: true, force: true }), restore);
  mkdirSync(process.env.CODE_SHELL_HOME!, { recursive: true });
  writeFileSync(
    join(process.env.CODE_SHELL_HOME!, "settings.json"),
    JSON.stringify({ pet: { chatModelKey: "claude-code/sonnet" }, ...options.settings }),
  );
  const store = new FocusLogStore(join(home, "sessions"));
  const steps: string[] = [];
  const starts: Array<{ sessionId: string; toolProfile?: unknown }> = [];
  const claims: string[] = [];
  const callBusiness = (async (
    method: string,
    input: { type?: string; sessionId?: string; claim?: { owner: string } },
  ) => {
    steps.push(method === "focus/log" ? `log:${input.type}` : `${method}:${input.sessionId ?? ""}`);
    if (input.claim) claims.push(input.claim.owner);
    if (method === "focus/log") return store.run(input, new Int32Array(new SharedArrayBuffer(4)));
    if (method === "focus/digests")
      return {
        segments: [segment],
        left: 0,
        sources: { claude: { enabled: false }, codex: { enabled: false } },
        ...options.digests,
      };
    if (method === "sessions/deleteFiles") return undefined;
    throw Error(`Unexpected ${method}`);
  }) as never;
  const runtime = {
    epoch: 1,
    ensure: async (request: { sessionId: string; toolProfile?: unknown }) => {
      starts.push(request);
      steps.push(`ensure:${request.sessionId}`);
      return {};
    },
    send: async (sessionId: string, input: { modelTraceSource?: string }) => {
      steps.push(`send:${sessionId}:${input.modelTraceSource}`);
      return { ok: true, reason: "completed", text: answers.shift() ?? ANSWER };
    },
    stop: async (sessionId: string) => {
      steps.push(`stop:${sessionId}`);
    },
  };
  const sent: string[] = [];
  const window = (name: string, closed = false) => ({
    isDestroyed: () => closed,
    webContents: {
      isDestroyed: () => false,
      send: (channel: string) => {
        if (name === "closing") throw Error("Window is closing");
        sent.push(`${name}:${channel}`);
      },
    },
  });
  const focus = createDesktopFocus({
    callBusiness,
    externalControl: () => (options.runtime === false ? null : (runtime as never)),
    windows: () => [window("closing"), window("closed", true), window("open")] as never,
    mimiSessionId: () => undefined,
    reportProjects:
      options.reportProjects ??
      (async () => {
        steps.push("projects");
      }),
    leaseOwner: options.leaseOwner,
    now: () => T0,
    readSettings: options.readSettings,
  });
  return { focus, store, steps, starts, sent, claims };
}

/** An API model served here, so a test sees that it was never called; and the settings naming it. */
async function servedApi() {
  const api: string[] = [];
  const server = createServer((request, response) => {
    api.push(`${request.method} ${request.url}`);
    response.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => void server.close());
  const settings = {
    credentials: [
      {
        id: "fixture-key",
        catalogId: "openai",
        apiKey: "unused-fixture-key",
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      },
    ],
    modelConnections: [
      {
        id: "main",
        catalogId: "openai",
        tag: "text",
        model: "gpt-4o",
        credentialId: "fixture-key",
      },
    ],
    defaults: { text: "main" },
  };
  return { api, settings };
}

/** One Claude Code record this week, so a week report has something to ask about. */
function recordThisWeek(store: FocusLogStore) {
  store.run(
    {
      type: "run",
      run: {
        trigger: "manual",
        by: "external",
        newItems: [],
        records: [
          {
            session: "claude:s1",
            day: DAY,
            item: null,
            text: "看了 a025",
            title: "a025",
            source: "claude",
            at: T0,
          },
        ],
        days: [],
        seen: [],
        left: 0,
      },
    },
    new Int32Array(new SharedArrayBuffer(4)),
  );
}

describe("Focus in Main's composition", () => {
  test("an external question runs as Focus's hidden Session and is removed once its runtime stops", async () => {
    const f = setup();
    expect(await f.focus.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
    const id = f.starts[0]!.sessionId;
    expect(id).toMatch(/^pet-focus-[a-f0-9-]{36}$/);
    expect(f.starts[0]!.toolProfile).toMatchObject({ preset: "focus-organize" });
    expect(f.steps).toEqual([
      "log:plan",
      "projects",
      "focus/digests:",
      // What the owner changed while the sessions were read is what the question is built from.
      "log:plan",
      `ensure:${id}`,
      `send:${id}:focus-organize-external`,
      `stop:${id}`,
      `sessions/deleteFiles:${id}`,
      "log:run",
      "log:release",
    ]);
    // Live windows only, and one that is closing does not keep the others from hearing it.
    expect(f.sent.length).toBeGreaterThan(0);
    expect(new Set(f.sent)).toEqual(new Set(["open:taskInbox:focusChanged"]));
  });

  test("a week report asks the model organizing asks, as the same kind of hidden question", async () => {
    const f = setup({
      answers: [
        ANSWER,
        JSON.stringify({
          summary: "这周在收尾 0.12 发版。",
          focuses: [{ ref: "F1", text: "核对了发版清单。" }],
        }),
      ],
    });
    expect(await f.focus.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
    f.steps.length = 0;
    // T0 is a Tuesday in every time zone from UTC-12 to UTC+14.
    expect(await f.focus.actions.week({ action: "start", week: "this" })).toMatchObject({
      state: "running",
      week: "2026-12-07",
    });
    for (let tries = 0; f.focus.weekly.status().state === "running" && tries < 2_000; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.focus.weekly.status()).toMatchObject({
      state: "idle",
      last: { status: "done", week: "2026-12-07" },
    });
    const id = f.starts[1]!.sessionId;
    expect(id).not.toBe(f.starts[0]!.sessionId);
    // The same hidden question as organizing, with the week's own instructions.
    expect(f.starts[1]!.toolProfile).toEqual({
      preset: "focus-organize",
      instructions: WEEK_SYSTEM_PROMPT,
    });
    expect(f.steps).toEqual([
      "log:read",
      "log:read",
      `ensure:${id}`,
      `send:${id}:focus-organize-external`,
      `stop:${id}`,
      `sessions/deleteFiles:${id}`,
      "log:week",
    ]);
    expect(
      f.store.run(
        { type: "read", query: { view: "week" } },
        new Int32Array(new SharedArrayBuffer(4)),
      ),
    ).toMatchObject({
      report: {
        week: "2026-12-07",
        by: "external",
        text: "这周在收尾 0.12 发版。\n\n### 0.12 发版\n\n核对了发版清单。",
      },
    });
  });

  test("a week report fails the way organizing does when the external model is not there", async () => {
    // An API model is set up too, served here: the external model failing must not reach it.
    const { api, settings } = await servedApi();
    const f = setup({ runtime: false, settings });
    recordThisWeek(f.store);
    expect(await f.focus.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "provider",
      by: "external",
      external: "not-ready",
      // The log keeps Focus's own line, never the notice reply's.
      detail: "the external runtime is not ready",
    });
    expect(api).toEqual([]);
  });

  test("a week report asks no model when the one chosen for Focus is gone", async () => {
    // Mimi is on Claude Code and an API model is served here: neither stands in for it.
    const { api, settings } = await servedApi();
    const f = setup({
      settings: {
        ...settings,
        pet: { chatModelKey: "claude-code/sonnet", focus: { organize: { modelKey: "removed" } } },
      },
    });
    recordThisWeek(f.store);
    expect(await f.focus.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "model-unavailable",
    });
    expect(f.steps).toEqual(["log:read", "log:read"]);
    expect(api).toEqual([]);
  });

  test("a malformed user settings file cannot silently select defaults for Focus", async () => {
    const f = setup();
    recordThisWeek(f.store);
    const path = join(process.env.CODE_SHELL_HOME!, "settings.json");
    writeFileSync(path, "{");
    for (const result of [
      await f.focus.organizer.start("manual"),
      await f.focus.weekly.start("this"),
    ])
      expect(result).toMatchObject({ status: "failed", code: "settings-unreadable" });
    expect(f.starts).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("{");
  });

  test("an unreadable organize setting fails before reading any sessions", async () => {
    const f = setup({
      readSettings: () => {
        throw Error("cannot read");
      },
    });
    expect(await f.focus.organizer.start("schedule")).toMatchObject({
      status: "failed",
      code: "settings-unreadable",
    });
    expect(f.steps).toEqual(["log:plan", "log:release"]);
  });

  test("a week report reads the settings once: when that read fails, it asks no model, not even Mimi's", async () => {
    // Read again, the settings would name Codex for Focus and Claude Code for Mimi.
    let reads = 0;
    const f = setup({
      settings: {
        pet: {
          chatModelKey: "claude-code/sonnet",
          focus: { organize: { modelKey: "codex/gpt-6.1-sol" } },
        },
      },
      readSettings: () => {
        reads += 1;
        if (reads === 1) throw new Error("Settings briefly unreadable");
        return new SettingsManager(resolveNoRepoCwd(), "full").get();
      },
    });
    recordThisWeek(f.store);
    expect(await f.focus.weekly.start("this")).toMatchObject({
      status: "failed",
      code: "settings-unreadable",
    });
    expect(f.steps).toEqual(["log:read", "log:read"]);
    expect(reads).toBe(1);
  });

  test("the sessions are read only once the projects have been reported", async () => {
    let reported: (() => void) | undefined;
    const f = setup({
      reportProjects: () =>
        new Promise<void>((resolve) => {
          reported = resolve;
        }),
    });
    const run = f.focus.organizer.start("manual");
    for (let tries = 0; !reported && tries < 2_000; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The Host reads no Claude Code or Codex session before it knows the projects.
    expect(f.steps).toEqual(["log:plan"]);
    reported!();
    expect(await run).toMatchObject({ status: "done", records: 1 });
    expect(f.steps.slice(0, 2)).toEqual(["log:plan", "focus/digests:"]);
  });

  test("an organize still reads its sessions when reporting the projects fails", async () => {
    const f = setup({
      reportProjects: async () => {
        throw Error("projects unavailable");
      },
    });
    expect(await f.focus.organizer.start("manual")).toMatchObject({ status: "done", records: 1 });
    expect(f.steps).toContain("focus/digests:");
    expect(await logged('"focus.digests.projects_failed"', 1)).toEqual([
      expect.objectContaining({ error: "Error: projects unavailable" }),
    ]);
  });

  test("a failed question is told by its reason, for the window to say in its own language", async () => {
    const f = setup({ runtime: false });
    const result = await f.focus.organizer.start("manual");
    expect(result).toMatchObject({
      status: "failed",
      code: "provider",
      by: "external",
      external: "not-ready",
    });
    // The log keeps Focus's own line, never the notice reply's.
    expect(result.status === "failed" ? result.detail : undefined).toBe(
      "the external runtime is not ready",
    );
  });

  test("the organize lease is held under the owner it is given", async () => {
    const owner = focusLeaseOwner("/fixture/user-data");
    const f = setup({ leaseOwner: owner });
    expect(await f.focus.organizer.start("manual")).toMatchObject({ status: "done" });
    // Taken at the start, renewed before the batch.
    expect(f.claims).toEqual([owner, owner]);
  });

  test("a source that failed or left its oldest sessions unread is logged by name only", async () => {
    const f = setup({
      digests: {
        sources: {
          claude: { enabled: true, truncated: true },
          codex: { enabled: true, error: "EACCES" },
        },
        native: { truncated: true },
      },
    });
    await f.focus.organizer.start("manual");
    const lines = await logged('"focus.digests.', 3);
    expect(lines.map(({ msg, source, error }) => [msg, source, error]).sort()).toEqual([
      ["focus.digests.source_failed", "codex", "EACCES"],
      ["focus.digests.source_truncated", "claude", undefined],
      ["focus.digests.source_truncated", "codeshell", undefined],
    ]);
  });
});

describe("the model an organize asks", () => {
  // Resolving a model also reads the user's model catalog under HOME: never the real one.
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), "focus-models-"));
    const restore = setTestHome(home);
    cleanups.push(() => rmSync(home, { recursive: true, force: true }), restore);
  });

  /** Mimi on Claude Code; two API connections. */
  function settings(organize?: Record<string, unknown>, pet: Record<string, unknown> = {}) {
    return {
      credentials: [{ id: "fixture-key", catalogId: "openai", apiKey: "unused-fixture-key" }],
      modelConnections: [
        {
          id: "aux",
          catalogId: "openai",
          tag: "text",
          model: "gpt-4o-mini",
          credentialId: "fixture-key",
        },
        {
          id: "main",
          catalogId: "openai",
          tag: "text",
          model: "gpt-4o",
          credentialId: "fixture-key",
        },
      ],
      defaults: { text: "main", auxText: "aux" },
      pet: {
        chatModelKey: "claude-code/sonnet",
        ...pet,
        ...(organize ? { focus: { organize } } : {}),
      },
    } as unknown as ReturnType<SettingsManager["get"]>;
  }
  const request = () => ({ systemPrompt: "s", user: "u", signal: new AbortController().signal });

  function ask(value: ReturnType<typeof settings>) {
    const asked: string[] = [];
    let reads = 0;
    const chosen = focusModels("/unused", {
      readSettings: () => {
        reads += 1;
        return value;
      },
      external: async (model) => {
        asked.push(model);
        if (model.startsWith("codex/")) throw new Error("Codex 未登录");
        return "{}";
      },
      callNative: async (config) => {
        asked.push(config.model);
        return "{}";
      },
    });
    return { ...chosen, asked, reads: () => reads };
  }

  test("none chosen: Mimi's model, from one settings read", async () => {
    const chosen = ask(settings());
    expect(chosen.channel).toBe("external");
    expect(chosen.models).toHaveLength(1);
    await chosen.models[0]!(request());
    expect(chosen.asked).toEqual(["claude-code/sonnet"]);
    expect(chosen.reads()).toBe(1);
  });

  test("a workbench-only default leaves Focus on the configured native defaults", async () => {
    const base = settings(undefined, { chatModelKey: undefined });
    const chosen = ask({
      ...base,
      sessionDefaults: { model: "external-runtime/codex-app-server/orchard/spark" },
    });
    expect(chosen.channel).toBe("api");
    await chosen.models[0]!(request());
    expect(chosen.asked).toEqual(["gpt-4o-mini"]);
  });

  test("existing unsupported Mimi and Focus choices require reselection without fallback", async () => {
    const orchard = "external-runtime/codex-app-server/orchard/spark";
    for (const key of [orchard, orchard + " ", "", 42]) {
      for (const value of [
        settings({ modelKey: key }),
        settings(undefined, { chatModelKey: key }),
      ]) {
        const chosen = ask(value);
        expect(chosen.channel).toBe("unavailable");
        await expect(chosen.models[0]!(request())).rejects.toThrow("请重新选择模型");
        expect(chosen.asked).toEqual([]);
      }
    }
  });

  test("the chosen model is asked alone, whatever Mimi uses", async () => {
    const chosen = ask(settings({ modelKey: "main" }));
    expect(chosen.channel).toBe("api");
    expect(chosen.models).toHaveLength(1);
    await chosen.models[0]!(request());
    // No background task model first, and not Mimi's own.
    expect(chosen.asked).toEqual(["gpt-4o"]);
  });

  test("a chosen model that no longer resolves is unavailable, and nothing else is asked", async () => {
    const chosen = ask(settings({ modelKey: "removed" }));
    expect(chosen.channel).toBe("unavailable");
    await expect(chosen.models[0]!(request())).rejects.toThrow("所选模型已不可用");
    expect(chosen.asked).toEqual([]);
  });

  test("a chosen external model that fails is never followed by an API model", async () => {
    const chosen = ask(settings({ modelKey: "codex/gpt-6.1-sol" }, { chatModelKey: "main" }));
    expect(chosen.channel).toBe("external");
    expect(chosen.models).toHaveLength(1);
    await expect(chosen.models[0]!(request())).rejects.toThrow("Codex 未登录");
    expect(chosen.asked).toEqual(["codex/gpt-6.1-sol"]);
  });

  test("unreadable settings: no model, never a guess", () => {
    const chosen = focusModels("/unused", {
      readSettings: () => {
        throw new Error("Settings unavailable");
      },
    });
    expect(chosen.channel).toBe("settings-unreadable");
    expect(chosen.models).toHaveLength(0);
  });

  test("a read that failed is not retried: no later read swaps the chosen model for Mimi's", async () => {
    const value = settings({ modelKey: "codex/gpt-6.1-sol" }, { chatModelKey: "main" });
    const asked: string[] = [];
    let reads = 0;
    const chosen = focusModels("/unused", {
      readSettings: () => {
        reads += 1;
        if (reads === 1) throw new Error("Settings briefly unreadable");
        return value;
      },
      external: async (model) => {
        asked.push(model);
        return "{}";
      },
      callNative: async (config) => {
        asked.push(config.model);
        return "{}";
      },
    });
    expect(chosen.channel).toBe("settings-unreadable");
    expect(chosen.models).toHaveLength(0);
    for (const model of chosen.models)
      await expect(model(request())).rejects.toThrow("Settings briefly unreadable");
    expect(asked).toEqual([]);
    expect(reads).toBe(1);
  });
});
