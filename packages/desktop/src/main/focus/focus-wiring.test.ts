import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import type { FocusSegment } from "../../shared/focus-log.js";
import { focusLeaseOwner } from "./focus-organize.js";
import { createDesktopFocus } from "./focus-wiring.js";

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
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "focus-wiring-"));
  const restore = setTestHome(home);
  cleanups.push(() => rmSync(home, { recursive: true, force: true }), restore);
  mkdirSync(process.env.CODE_SHELL_HOME!, { recursive: true });
  writeFileSync(
    join(process.env.CODE_SHELL_HOME!, "settings.json"),
    JSON.stringify({ pet: { chatModelKey: "claude-code/sonnet" } }),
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
      return { ok: true, reason: "completed", text: ANSWER };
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
  });
  return { focus, steps, starts, sent, claims };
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
