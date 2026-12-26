import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { externalDecisionMirror } from "../../shared/pending-approvals.js";
import type { ProtectedAppId } from "../../shared/protected-apps.js";
import {
  ExternalRuntimeApprovals,
  settleWindowDecision,
  type ExternalApprovalEvent,
} from "../external-runtime-approvals.js";
import { ApplicationGrants } from "./app-grants.js";
import { CuaActivityChannel } from "./cua-activity-proxy.js";
import { createCuaActivityServer } from "./cua-activity-server.js";
import { InputGate } from "./input-gate.js";
import { confirmProtectedApp } from "./protected-app-confirmation.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const WINDOW = 7;

function approvals(timeoutMs?: number) {
  const events: ExternalApprovalEvent[] = [];
  const log: unknown[] = [];
  const window = { isDestroyed: () => false, webContents: { id: WINDOW, send: () => {} } };
  const router = new ExternalRuntimeApprovals({
    windows: () => [window] as never,
    approvalLog: { append: (entry) => void log.push(entry), failed: () => {} },
    ...(timeoutMs ? { timeoutMs } : {}),
    onPendingChange: (event) => events.push(event),
  });
  const requests = () =>
    events.filter(
      (event): event is Extract<ExternalApprovalEvent, { type: "requested" }> =>
        event.type === "requested",
    );
  /** The nth card, once it is on screen. */
  const card = async (index = 0) => {
    const until = Date.now() + 8_000;
    while (requests().length <= index) {
      if (Date.now() > until) throw new Error("no card");
      await Bun.sleep(5);
    }
    return requests()[index]!;
  };
  const click = (requestId: string, payload: Record<string, unknown>) =>
    settleWindowDecision(router, { requestId, manual: true, ...payload }, WINDOW);
  return { router, events, requests, card, click, log };
}

test("only a click in the asking window approves; phone, IM and automatic answers cannot", async () => {
  const f = approvals();
  const answer = confirmProtectedApp(() => f.router)(
    { session: "s", app: "codeshell", action: "click" },
    new AbortController().signal,
  );
  const { requestId, request } = await f.card();
  expect(request).toMatchObject({
    riskLevel: "high",
    protectedApp: { app: "codeshell", action: "click" },
  });
  const yes = { approved: true, always: true, scope: "session" as const };
  expect(f.router.pendingAll()).toEqual([]);
  expect(f.router.pendingForSession("s", WINDOW)).toEqual([]);
  expect(f.router.pendingForWindow(WINDOW)).toHaveLength(1);
  expect(f.router.settle(requestId, yes, undefined, { kind: "im" } as never)).toBe(false);
  expect(f.router.settle(requestId, yes, WINDOW, { kind: "phone" } as never)).toBe(false);
  expect(f.router.settleForSession("s", requestId, yes, WINDOW)).toBe(false);
  expect(f.click(requestId, { approved: true, manual: false })).toBe(false);
  expect(settleWindowDecision(f.router, { requestId, manual: true, approved: true }, 8)).toBe(
    false,
  );
  expect(f.click(requestId, yes)).toBe(true);
  expect(await answer).toBe("session");
  await Bun.sleep(5);
  expect(f.log).toHaveLength(1);
});

test("a denial, a deadline, a withdrawal and a missing window are told apart", async () => {
  const live = new AbortController().signal;
  const ask = { session: "s", app: "com.apple.terminal" } as const;
  const f = approvals();
  const denied = confirmProtectedApp(() => f.router)(ask, live);
  f.click((await f.card()).requestId, { approved: false });
  expect(await denied).toBe("denied");
  const once = confirmProtectedApp(() => f.router)(ask, live);
  f.click((await f.card(1)).requestId, { approved: true });
  expect(await once).toBe("once");
  const stop = new AbortController();
  const withdrawn = confirmProtectedApp(() => f.router)(ask, stop.signal);
  await f.card(2);
  stop.abort();
  expect(await withdrawn).toBe("unanswered");
  expect(f.router.pendingCount).toBe(0);
  expect(await confirmProtectedApp(() => approvals(20).router)(ask, live)).toBe("timed-out");
  expect(await confirmProtectedApp(() => null)(ask, live)).toBe("unanswered");
});

test("the question joins the Host's one list of waiting requests", async () => {
  const f = approvals();
  const calls: unknown[][] = [];
  f.router.subscribe(
    externalDecisionMirror((async (...args: unknown[]) => void calls.push(args)) as never),
  );
  const answer = confirmProtectedApp(() => f.router)(
    { session: "s", app: "com.apple.terminal", action: "click" },
    new AbortController().signal,
  );
  const { requestId } = await f.card();
  f.click(requestId, { approved: false });
  await answer;
  await Bun.sleep(5);
  expect(calls).toMatchObject([
    ["approvals/external", { type: "requested", sessionId: "s", requestId, risk: "high" }],
    ["approvals/external", { type: "resolved", requestId, decision: "denied" }],
  ]);
});

/** The real proxy process, socket server, grants and approval router; only the driver is fake. */
async function chain(
  options: {
    timeoutMs?: number;
    allowed?: Set<ProtectedAppId>;
    apps?: Record<string, string>;
    identifyMs?: number;
  } = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "cs-protected-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const f = approvals(options.timeoutMs);
  const gate = new InputGate();
  const grants = new ApplicationGrants(
    async ({ value }) => {
      if (options.identifyMs) await Bun.sleep(options.identifyMs);
      const bundle = options.apps?.[value] ?? (value === "77" ? "com.apple.Terminal" : undefined);
      return { bundle: bundle ?? "com.apple.calculator", path: `/${value}.app`, requirement: "x" };
    },
    {
      allowed: (app) => !!options.allowed?.has(app),
      confirm: confirmProtectedApp(() => f.router),
    },
  );
  grants.begin("live");
  const server = await createCuaActivityServer({ grants, gate, onOperation: () => {} });
  cleanups.push(() => server.close());
  const seen = join(folder, "driver.log");
  writeFileSync(seen, "");
  const driver = join(folder, "driver");
  writeFileSync(
    driver,
    `#!/usr/bin/env node\nconst fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;fs.appendFileSync(${JSON.stringify(seen)},r.id+'\\n');process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:'done'}]}})+'\\n')});\n`,
  );
  chmodSync(driver, 0o755);
  const child = spawn(
    process.execPath,
    [join(import.meta.dir, "cua-activity-proxy.ts"), "--driver", driver, "--socket", "/x.sock"],
    {
      env: {
        ...process.env,
        CODE_SHELL_CUA_ACTIVITY_SOCKET: server.socketPath,
        CODE_SHELL_CUA_ACTIVITY_TOKEN: server.token,
        CODE_SHELL_CUA_REQUIRE_APP_GRANTS: "1",
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  cleanups.push(() => child.kill());
  const messages: any[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
  const send = (value: unknown) => void child.stdin.write(`${JSON.stringify(value)}\n`);
  const act = (id: number, pid = 77, session = "live") =>
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "press_key",
        arguments: { pid, key: "Return" },
        _meta: { "codeshell/sessionIds": ["child", session], progressToken: id },
      },
    });
  const response = async (id: number) => {
    const until = Date.now() + 8_000;
    for (;;) {
      const found = messages.find((message) => message.id === id);
      if (found) return found;
      if (Date.now() > until) throw new Error(`no response ${id}`);
      await Bun.sleep(5);
    }
  };
  const reason = async (id: number) => (await response(id)).result.structuredContent?.reason;
  const driven = () => readFileSync(seen, "utf8").trim().split("\n").filter(Boolean).map(Number);
  return { ...f, gate, grants, child, messages, send, act, response, reason, driven };
}

test("once lets exactly one call through; the caller hears that a person is being asked", async () => {
  const c = await chain();
  c.act(1);
  const first = await c.card();
  // The card belongs to the root session, where the user is looking.
  expect(first).toMatchObject({
    sessionId: "live",
    request: { protectedApp: { app: "com.apple.terminal", action: "press_key" } },
  });
  await Bun.sleep(50);
  expect(c.driven()).toEqual([]);
  expect(c.messages).toContainEqual({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken: 1, progress: 1, message: "codeshell/waiting-for-user" },
  });
  c.click(first.requestId, { approved: true });
  expect((await c.response(1)).result.content[0].text).toBe("done");
  c.act(2);
  c.click((await c.card(1)).requestId, { approved: false });
  expect(await c.reason(2)).toBe("protected-app-denied");
  expect(c.driven()).toEqual([1]);
}, 20_000);

test("allowing the session asks once; the setting asks never and closes again at once", async () => {
  const allowed = new Set<ProtectedAppId>();
  const c = await chain({ allowed });
  c.act(1);
  c.click((await c.card()).requestId, { approved: true, always: true, scope: "session" });
  c.act(2);
  await c.response(2);
  expect(c.requests()).toHaveLength(1);
  c.grants.forget("live");
  c.grants.begin("live");
  allowed.add("com.apple.terminal");
  c.act(3);
  await c.response(3);
  expect(c.requests()).toHaveLength(1);
  allowed.clear();
  c.act(4);
  c.click((await c.card(1)).requestId, { approved: false });
  expect(await c.reason(4)).toBe("protected-app-denied");
  expect(c.driven()).toEqual([1, 2, 3]);
}, 20_000);

test("nobody answering refuses the call as timed out, never as the user's stop", async () => {
  const c = await chain({ timeoutMs: 300 });
  c.act(1);
  expect(await c.reason(1)).toBe("protected-app-timed-out");
  expect((await c.response(1)).result.content[0].text).not.toContain("Stop");
  expect(c.driven()).toEqual([]);
}, 20_000);

test("stopping the run, cancelling the call or losing the client takes the card back", async () => {
  const c = await chain();
  c.act(1);
  await c.card();
  c.grants.cancel("live");
  expect(await c.reason(1)).toBe("turn-ended");
  expect(c.router.pendingCount).toBe(0);

  c.grants.endTurn("live");
  c.grants.begin("live");
  c.act(2);
  const second = await c.card(1);
  c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
  await Bun.sleep(50);
  expect(c.router.pendingCount).toBe(1);
  c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  while (c.router.pendingCount) await Bun.sleep(5);
  expect(c.click(second.requestId, { approved: true })).toBe(false);

  // The connection still works, and the next call is asked about on its own.
  c.act(3);
  c.click((await c.card(2)).requestId, { approved: true });
  await c.response(3);
  c.act(4);
  await c.card(3);
  c.child.kill("SIGKILL");
  while (c.router.pendingCount) await Bun.sleep(5);
  expect(c.driven()).toEqual([3]);
  expect(c.messages.some((message) => message.id === 2)).toBe(false);
}, 20_000);

test("a stop while the card waits holds even if the user then allows it", async () => {
  const c = await chain();
  c.act(1);
  await c.card();
  c.gate.stopAll();
  c.click(c.requests()[0]!.requestId, { approved: true });
  expect(["user-stop", "turn-ended"]).toContain(await c.reason(1));
  expect(c.driven()).toEqual([]);
}, 20_000);

test("a card outlasts the time a plain authorization may take", async () => {
  const f = approvals();
  const grants = new ApplicationGrants(
    async () => ({ bundle: "com.apple.Terminal", path: "/T.app", requirement: "x" }),
    { allowed: () => false, confirm: confirmProtectedApp(() => f.router) },
  );
  grants.begin("live");
  const server = await createCuaActivityServer({
    grants,
    gate: new InputGate(),
    onOperation: () => {},
  });
  cleanups.push(() => server.close());
  const channel = new CuaActivityChannel(server.socketPath, server.token, undefined, 80);
  cleanups.push(() => channel.close());
  await channel.waitForGate();
  const answer = channel.authorize(randomUUID(), { kind: "pid", value: "7" }, "live", "click");
  const { requestId } = await f.card();
  await Bun.sleep(300);
  expect(f.click(requestId, { approved: true })).toBe(true);
  expect(typeof (await answer)).toBe("function");
});

test("a waiting card holds back only its own Session, not others on the same connection", async () => {
  const c = await chain();
  c.grants.begin("other");
  c.act(1);
  const first = await c.card();
  c.act(2, 78);
  c.act(3, 79, "other");
  c.act(4, 77, "other");
  await c.response(3);
  // The same application stays with the call that is being asked about.
  expect(await c.reason(4)).toBe("app-busy");
  expect(c.driven()).toEqual([3]);
  c.click(first.requestId, { approved: true });
  await c.response(2);
  expect(c.driven()).toEqual([3, 1, 2]);
  expect(c.requests()).toHaveLength(1);
}, 20_000);

test("two Sessions can be asked at once, and each answer runs its own call", async () => {
  const c = await chain({ apps: { 80: "com.googlecode.iterm2" } });
  c.grants.begin("other");
  c.act(1);
  const first = await c.card();
  c.act(2, 80, "other");
  const second = await c.card(1);
  expect(second.sessionId).toBe("other");
  c.click(second.requestId, { approved: true });
  await c.response(2);
  c.click(first.requestId, { approved: false });
  expect(await c.reason(1)).toBe("protected-app-denied");
  expect(c.driven()).toEqual([2]);
}, 20_000);

test("a call its caller gave up on while queued behind a card never runs", async () => {
  const c = await chain();
  c.act(1);
  const { requestId } = await c.card();
  c.act(2, 78);
  c.act(3, 78);
  c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  await Bun.sleep(100);
  c.click(requestId, { approved: false });
  await c.response(3);
  expect(c.driven()).toEqual([3]);
}, 20_000);

test("a call taken back while its application is looked up neither asks nor runs", async () => {
  const c = await chain({ identifyMs: 250 });
  c.act(9, 79);
  await c.response(9);
  for (const [id, pid] of [
    [1, 77],
    [2, 78],
  ] as const) {
    c.act(id, pid);
    await Bun.sleep(100);
    c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
    await Bun.sleep(400);
    expect(c.router.pendingCount).toBe(0);
  }
  c.act(3, 79);
  await c.response(3);
  expect(c.driven()).toEqual([9, 3]);
}, 20_000);
