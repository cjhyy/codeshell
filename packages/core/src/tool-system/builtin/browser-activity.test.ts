import { test, expect, afterEach } from "bun:test";
import { ToolRegistry } from "../registry.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { notificationItemToStreamEvent, notificationQueue } from "./agent-notifications.js";
import { browserDisplay } from "../../engine/browser-display.js";
import type { BrowserCallLifetime } from "../browser-bridge.js";
const sessionId = "browser-capture";
afterEach(() => {
  backgroundJobRegistry.dropForSession(sessionId);
  notificationQueue.reset(sessionId);
});
function execute(name: string, args: Record<string, unknown>, browser: object) {
  const registry = new ToolRegistry({ builtinTools: [name] });
  return registry.executeTool(name, args, {
    ctx: { browser, toolCallId: "sample", sessionId } as any,
  });
}
test("all four registered implementations capture machine outcomes independently of model text", async () => {
  const title = "private-page";
  const takeover = {
    id: "implicit",
    reason: "login",
    state: "waiting",
    title,
    url: "https://fixture.invalid/private",
  };
  const observed = await execute(
    "browser_observe",
    { mode: "snapshot" },
    { snapshot: async () => ({ takeover }) },
  );
  expect(observed.browser).toEqual({
    operation: "snapshot",
    milestone: true,
    takeover: { id: "implicit", reason: "login", state: "waiting" },
  });
  expect(observed.result).toContain(title);
  const nav = await execute(
    "browser_navigate",
    { url: takeover.url },
    { navigate: async () => ({ ok: true }) },
  );
  expect(nav.browser).toEqual({ operation: "navigate", milestone: true });
  const inspect = await execute(
    "browser_inspect",
    { mode: "dom" },
    { inspect: async () => ({ ok: false, code: "BLOCKED", data: title }) },
  );
  expect(inspect.browser).toEqual({
    operation: "dom",
    milestone: true,
    failed: true,
    code: "BLOCKED",
  });
  expect(inspect.isError).toBeFalsy();
  const ok = await execute(
    "browser_act",
    { action: "click", ref: "a", takeover },
    { click: async () => ({ ok: true, detail: "Error [NO_PROGRESS]: Browser handoff" }) },
  );
  expect(ok.browser).toEqual({ operation: "click", milestone: false });
  const bad = await execute(
    "browser_act",
    { action: "scroll", direction: "up" },
    { scroll: async () => ({ ok: false, code: "NO_PROGRESS", detail: "fine", takeover }) },
  );
  expect(bad.isError).toBe(true);
  expect(bad.browser).toEqual({
    operation: "scroll",
    milestone: true,
    failed: true,
    code: "NO_PROGRESS",
  });
});
test("same-name replacement never inherits browser activity even with forged source and metadata", async () => {
  const registry = new ToolRegistry({ builtinTools: ["browser_act"] });
  const toolName = "browser_act",
    id = "x",
    browser = { operation: "request_takeover", milestone: true } as const;
  registry.registerTool({ ...registry.getTool(toolName)! }, async () => ({
    ok: true,
    browser,
    result: "ok",
  }));
  const display = browserDisplay(registry, "hidden", false);
  const start = display({
    type: "tool_use_start",
    toolCall: { id, toolName, args: { browser }, browser, uiVisibility: "full" },
  });
  expect(start).toEqual({ type: "tool_use_start", toolCall: { id, toolName, args: { browser } } });
  expect(await registry.executeTool(toolName, {})).not.toHaveProperty("browser");
});
test("followers publish the original host ids and terminal states without matching output", async () => {
  const first = await execute(
    "browser_act",
    { action: "request_takeover" },
    {
      requestHumanTakeover: async (id: string) => ({
        ok: true,
        takeover: { id, state: "waiting", reason: "other" },
      }),
      takeoverStatus: async (id: string) => ({
        ok: true,
        takeover: { id, state: "returned", reason: "other" },
      }),
    },
  );
  const id = first.browser?.takeover?.id;
  expect(id).toBeTruthy();
  expect(first.browser?.operation).toBe("request_takeover");
  const download = await execute(
    "browser_act",
    { action: "download", ref: "a" },
    {
      download: async (_: string, id: string) => ({ ok: true, pendingDownload: id }),
      downloadStatus: async (id: string) => ({
        ok: true,
        download: { id, state: "completed", filename: "sample", receivedBytes: 4 },
      }),
    },
  );
  const transfer = download.browser?.downloads?.[0];
  expect(transfer?.state).toBe("pending");
  await Bun.sleep(0);
  const events = notificationQueue.drainAll(sessionId).map(notificationItemToStreamEvent);
  expect(events.map((e) => e.browserWork)).toEqual([
    { kind: "handoff", id },
    { kind: "download", id: transfer!.id },
  ]);
  expect(events.map((e) => e.status)).toEqual(["completed", "completed"]);
});

test("abort fences a delayed bridge reply and a tombstone keeps hidden output private", async () => {
  const toolName = "browser_act",
    id = "same";
  const registry = new ToolRegistry({ builtinTools: [toolName] });
  const display = browserDisplay(registry, "hidden", false);
  const args = { action: "scroll", direction: "up" };
  display({ type: "tool_use_start", toolCall: { id, toolName, args } });
  const delayed = Promise.withResolvers<object>();
  const ctrl = new AbortController();
  const ctx = { browser: { scroll: () => delayed.promise }, toolCallId: id, sessionId } as any;
  const first = registry.executeTool(toolName, args, { ctx, signal: ctrl.signal });
  ctrl.abort();
  expect((await first).isError).toBe(true);
  display({ type: "tombstone", messageId: id });
  const second = registry.executeTool(toolName, args, {
    ctx: { ...ctx, browser: { scroll: async () => ({ ok: true }) } },
  });
  delayed.resolve({ ok: false, code: "NO_PROGRESS" });
  expect((await second).browser).toEqual({ operation: "scroll", milestone: false });
  const late = display({
    type: "tool_result",
    result: { id, toolName, result: "private", browser: { operation: "scroll", milestone: true } },
  });
  expect(late).toMatchObject({ result: { uiVisibility: "hidden", withheld: true } });
  expect(JSON.stringify(late)).not.toContain("private");
});

const page = { url: "https://example.test/", elements: [] };
test.each([
  ["browser_observe", {}, { snapshot: async () => page }],
  ["browser_navigate", { url: page.url }, { navigate: async () => ({ ok: true }) }],
  ["browser_act", { action: "hover", ref: "e1" }, { hover: async () => ({ ok: true }) }],
  ["browser_inspect", { mode: "dom" }, { inspect: async () => ({ ok: true, mode: "dom" }) }],
])(
  "%s hands its own limits to the browser, also without a tool call id",
  async (name, args, use) => {
    const registry = new ToolRegistry({ builtinTools: [name] });
    for (const toolCallId of ["call-1", undefined]) {
      const bound: Array<[unknown, BrowserCallLifetime | undefined]> = [];
      const browser = {
        ...use,
        forActivity: (id: unknown, call?: BrowserCallLifetime) => {
          bound.push([id, call]);
          return use;
        },
      };
      const started = Date.now();
      const result = await registry.executeTool(name, args, {
        ctx: { browser, toolCallId } as any,
        timeoutMs: 60_000,
      });
      expect(result.isError).toBe(false);
      const [[id, call]] = bound as [(typeof bound)[0]];
      expect(id).toBe(toolCallId);
      expect(call?.deadline?.()).toBeWithin(started + 60_000, Date.now() + 60_001);
      expect(call?.signal?.aborted).toBe(false);
    }
  },
);

test("a call that acts on the page and is cut short leaves the outcome open", async () => {
  const never = () => new Promise<never>(() => {});
  const browser = { hover: never, navigate: never, snapshot: never };
  for (const [name, args, note] of [
    ["browser_act", { action: "hover", ref: "e1" }, true],
    ["browser_navigate", { url: page.url }, true],
    ["browser_observe", {}, false],
  ] as const) {
    const registry = new ToolRegistry({ builtinTools: [name] });
    const ctx = { browser } as any;
    const timedOut = await registry.executeTool(name, args, { ctx, timeoutMs: 10 });
    const run = new AbortController();
    const cancelled = registry.executeTool(name, args, { ctx, signal: run.signal });
    run.abort();
    for (const [result, reason] of [
      [timedOut, `Tool timed out after 10ms: ${name}`],
      [await cancelled, `Tool aborted: ${name}`],
    ] as const) {
      expect(result.error).toStartWith(reason);
      expect(result.error!.includes("outcome is unknown. Observe the current page")).toBe(note);
    }
  }
});

test("the time the user takes to choose a file is not the upload's own", async () => {
  const registry = new ToolRegistry({ builtinTools: ["browser_act"] });
  const upload = async () => {
    await Bun.sleep(120);
    return { ok: true };
  };
  const ctx = { browser: { upload } } as any;
  const args = { action: "upload", ref: "e1" };
  expect(await registry.executeTool("browser_act", args, { ctx, timeoutMs: 40 })).toMatchObject({
    isError: false,
    result: "File attached to the selected input",
  });
});

test("a result without a streamed preview still uses native ownership and cannot expose a hidden body", () => {
  const toolName = "browser_act",
    registry = new ToolRegistry({ builtinTools: [toolName] });
  const lone = {
    type: "tool_result",
    result: { id: "lone", toolName, isError: true, error: "private" },
  } as const;
  const hidden = browserDisplay(registry, "hidden", false)(lone);
  expect(hidden).toMatchObject({
    result: { uiVisibility: "hidden", isError: true, withheld: true },
  });
  expect(JSON.stringify(hidden)).not.toContain("private");
  expect(browserDisplay(registry, "milestones", false)(lone)).toMatchObject({
    result: { uiVisibility: "milestones", browser: { operation: "act", failed: true } },
  });
  expect(
    browserDisplay(
      registry,
      "milestones",
      false,
    )({ ...lone, itemSource: { channel: "externalRuntime" } }),
  ).toEqual({ ...lone, itemSource: { channel: "externalRuntime" } });
});
