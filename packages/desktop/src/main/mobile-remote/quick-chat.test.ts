import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MOBILE_QUICK_CHAT_LIMITS,
  MOBILE_QUICK_CHAT_PATH,
  createMobileQuickChat,
  nativeQuickChatTarget,
  type QuickChatCompletion,
  type QuickChatTarget,
} from "./quick-chat.js";

// Synthetic targets and replies only; no provider, credential or real setting is read.
type Call = {
  target: QuickChatTarget;
  input: Parameters<QuickChatCompletion>[1];
  signal: AbortSignal;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(options: { timeoutMs?: number } = {}) {
  const state = {
    target: {
      connectionId: "conn-secret-id",
      label: "Synthetic Model",
      fingerprint: "a".repeat(64),
    } as QuickChatTarget | undefined | "throw",
    clock: 1_000,
    replies: [] as Array<ReturnType<typeof deferred<Awaited<ReturnType<QuickChatCompletion>>>>>,
    auto: true as boolean,
    autoText: (n: number) => `reply ${n}`,
  };
  const calls: Call[] = [];
  const complete: QuickChatCompletion = (target, input, signal) => {
    calls.push({ target, input, signal });
    if (state.auto) return Promise.resolve({ text: state.autoText(calls.length) });
    const next = deferred<Awaited<ReturnType<QuickChatCompletion>>>();
    state.replies.push(next);
    signal.addEventListener("abort", () => next.reject(signal.reason), { once: true });
    return next.promise;
  };
  const chat = createMobileQuickChat({
    resolveTarget: () => {
      if (state.target === "throw") throw new Error("/Users/someone/.code-shell/settings.json bad");
      return state.target;
    },
    complete,
    key: new Uint8Array(32).fill(3),
    now: () => state.clock,
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  });
  const ctx = (over: Partial<{ deviceId: string; sessionId: string; cwd: string }> = {}) => {
    const auth = { ok: true };
    return {
      deviceId: "device-1",
      sessionId: "auth-1",
      cwd: "/work/a",
      ...over,
      auth,
      isAuthorized: async () => auth.ok,
    };
  };
  const get = (c = ctx()) => chat.respond({ method: "GET", body: body("") }, c);
  const post = (value: unknown, c = ctx(), signal?: AbortSignal) =>
    chat.respond(
      {
        method: "POST",
        body: body(typeof value === "string" ? value : JSON.stringify(value)),
        signal,
      },
      c,
    );
  return { chat, state, calls, ctx, get, post };
}

/** Lets the request get past its body read and authorization awaits. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 1));

async function* body(text: string) {
  if (text) yield Buffer.from(text);
}

async function token(h: ReturnType<typeof harness>, c = h.ctx()) {
  const reply = await h.get(c);
  return (reply.body as { model: { token: string } }).model.token;
}

const ask = (
  requestId: string,
  modelToken: string,
  messages = [{ role: "user", content: "hi" }],
) => ({
  requestId,
  modelToken,
  messages,
});

// ── GET: availability only ────────────────────────────────────────────────

test("opening the panel reports the model without generating anything", async () => {
  const h = harness();
  const reply = await h.get();
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({
    schemaVersion: 1,
    available: true,
    model: { label: "Synthetic Model" },
    limits: MOBILE_QUICK_CHAT_LIMITS,
  });
  const wire = JSON.stringify(reply.body);
  expect(wire).not.toContain("conn-secret-id");
  expect(wire).not.toContain("a".repeat(64));
  expect((reply.body as { model: { token: string } }).model.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(h.calls).toHaveLength(0);
});

test("without an allowed native text model the panel says unavailable and never calls", async () => {
  const h = harness();
  h.state.target = undefined;
  expect(await h.get()).toEqual({
    status: 200,
    body: {
      schemaVersion: 1,
      available: false,
      reason: "model_unavailable",
      limits: MOBILE_QUICK_CHAT_LIMITS,
    },
  });
  h.state.target = "throw";
  const failed = await h.get();
  expect(failed.body).toMatchObject({ available: false, reason: "model_unavailable" });
  expect(JSON.stringify(failed)).not.toContain("settings.json");
  expect(h.calls).toHaveLength(0);
});

test("an unauthorized device learns nothing, and other methods are not served", async () => {
  const h = harness();
  const c = h.ctx();
  c.auth.ok = false;
  expect((await h.get(c)).status).toBe(401);
  expect((await h.post(ask("req-00000001", "x".repeat(22)), c)).status).toBe(401);
  expect((await h.chat.respond({ method: "PUT", body: body("") }, h.ctx())).status).toBe(404);
  expect(h.calls).toHaveLength(0);
});

test("the token is bound to the device and workspace", async () => {
  const h = harness();
  const a = await token(h);
  expect(await token(h, h.ctx({ deviceId: "device-2" }))).not.toBe(a);
  expect(await token(h, h.ctx({ cwd: "/work/b" }))).not.toBe(a);
  expect(await token(h)).toBe(a);
});

// ── POST: explicit turns ───────────────────────────────────────────────────

test("two turns send exactly the phone's bounded history with no tools or session", async () => {
  const h = harness();
  const t = await token(h);
  const first = await h.post(ask("req-00000001", t, [{ role: "user", content: "first?" }]));
  expect(first).toEqual({
    status: 200,
    body: {
      schemaVersion: 1,
      requestId: "req-00000001",
      reply: { content: "reply 1" },
      model: { label: "Synthetic Model", token: t },
    },
  });
  const second = await h.post(
    ask("req-00000002", t, [
      { role: "user", content: "first?" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "second?" },
    ]),
  );
  expect((second.body as { reply: { content: string } }).reply.content).toBe("reply 2");
  expect(h.calls).toHaveLength(2);
  const { input, target } = h.calls[1]!;
  expect(input.messages).toEqual([
    { role: "user", content: "first?" },
    { role: "assistant", content: "reply 1" },
    { role: "user", content: "second?" },
  ]);
  expect(Object.keys(input).sort()).toEqual(["maxTokens", "messages", "systemPrompt"]);
  expect(input.maxTokens).toBe(MOBILE_QUICK_CHAT_LIMITS.maxReplyTokens);
  expect(input.systemPrompt).toContain("no tools");
  // The target called is the one the panel displayed.
  expect(target.label).toBe("Synthetic Model");
});

test("concurrent and repeated submissions of one action call the model once", async () => {
  const h = harness();
  h.state.auto = false;
  const t = await token(h);
  const one = h.post(ask("req-dup-0001", t));
  const two = h.post(ask("req-dup-0001", t));
  await flush();
  expect(h.calls).toHaveLength(1);
  h.state.replies[0]!.resolve({ text: "only once" });
  const [a, b] = await Promise.all([one, two]);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  expect((a.body as { reply: unknown }).reply).toEqual({ content: "only once" });
  expect((b.body as { reply: unknown }).reply).toEqual({ content: "only once" });
  const later = await h.post(ask("req-dup-0001", t));
  expect(later.body).toMatchObject({ reply: { content: "only once" }, duplicate: true });
  expect(h.calls).toHaveLength(1);
});

test("one id with a different body is a conflict, never a second call", async () => {
  const h = harness();
  const t = await token(h);
  await h.post(ask("req-conflict", t));
  const clash = await h.post(ask("req-conflict", t, [{ role: "user", content: "other" }]));
  expect(clash).toMatchObject({ status: 409, body: { code: "request_conflict", retry: "none" } });
  expect(h.calls).toHaveLength(1);
});

test("the same id from another device, pairing session or workspace is independent", async () => {
  const h = harness();
  for (const c of [
    h.ctx(),
    h.ctx({ deviceId: "device-2" }),
    h.ctx({ sessionId: "auth-2" }),
    h.ctx({ cwd: "/work/b" }),
  ]) {
    const reply = await h.post(ask("req-shared-01", await token(h, c)), c);
    expect(reply.status).toBe(200);
    expect(reply.body).not.toHaveProperty("duplicate");
  }
  expect(h.calls).toHaveLength(4);
});

test("a second question while one is running is busy, not queued", async () => {
  const h = harness();
  h.state.auto = false;
  const t = await token(h);
  const running = h.post(ask("req-busy-001", t));
  await flush();
  const busy = await h.post(ask("req-busy-002", t));
  expect(busy).toMatchObject({ status: 429, body: { code: "busy", retry: "same_request" } });
  // Another phone still fits under the global cap of two…
  const other = h.ctx({ deviceId: "device-2" });
  const second = h.post(ask("req-busy-003", await token(h, other)), other);
  await flush();
  // …a third does not.
  const third = h.ctx({ deviceId: "device-3" });
  expect((await h.post(ask("req-busy-004", await token(h, third)), third)).status).toBe(429);
  expect(h.calls).toHaveLength(2);
  h.state.replies[0]!.resolve({ text: "done" });
  h.state.replies[1]!.resolve({ text: "done" });
  await Promise.all([running, second]);
  // Busy was not recorded: the same action may be sent again once free.
  h.state.auto = true;
  expect((await h.post(ask("req-busy-002", t))).status).toBe(200);
});

// ── Authority and target changes ───────────────────────────────────────────

test("losing access before or during the call stops it and withholds the reply", async () => {
  const h = harness();
  h.state.auto = false;
  const c = h.ctx();
  const t = await token(h, c);
  const pending = h.post(ask("req-revoke-1", t), c);
  await flush();
  c.auth.ok = false;
  h.state.replies[0]!.resolve({ text: "secret answer" });
  const revoked = await pending;
  expect(revoked.status).toBe(401);
  expect(JSON.stringify(revoked)).not.toContain("secret answer");
  expect((await h.post(ask("req-revoke-1", t), c)).status).toBe(401);
  expect(h.calls).toHaveLength(1);
});

test("a stale model token is refused before any call", async () => {
  const h = harness();
  const t = await token(h);
  h.state.target = { connectionId: "conn-2", label: "Other Model", fingerprint: "b".repeat(64) };
  const changed = await h.post(ask("req-model-01", t));
  expect(changed).toMatchObject({
    status: 409,
    body: { code: "model_changed", retry: "same_request", model: { label: "Other Model" } },
  });
  expect(h.calls).toHaveLength(0);
});

test("a model change during the call withholds the reply and is not re-sent", async () => {
  const h = harness();
  h.state.auto = false;
  const t = await token(h);
  const pending = h.post(ask("req-model-02", t));
  await flush();
  h.state.target = { connectionId: "conn-2", label: "Other Model", fingerprint: "b".repeat(64) };
  h.state.replies[0]!.resolve({ text: "from the old model" });
  const changed = await pending;
  expect(changed).toMatchObject({
    status: 409,
    body: { code: "model_changed", retry: "new_request" },
  });
  expect(JSON.stringify(changed)).not.toContain("old model");
  const again = await h.post(ask("req-model-02", t));
  expect(again).toMatchObject({
    status: 409,
    body: { code: "model_changed", retry: "new_request" },
  });
  expect(h.calls).toHaveLength(1);
});

test("an unavailable model is a 503 with the draft kept and no call", async () => {
  const h = harness();
  const t = await token(h);
  h.state.target = undefined;
  expect(await h.post(ask("req-unavail-1", t))).toMatchObject({
    status: 503,
    body: { code: "model_unavailable", retry: "same_request" },
  });
  h.state.target = "throw";
  const failed = await h.post(ask("req-unavail-1", t));
  expect(failed.status).toBe(503);
  expect(JSON.stringify(failed)).not.toContain("settings.json");
  expect(h.calls).toHaveLength(0);
});

// ── Cancellation, timeout and failures ───────────────────────────────────────

test("a disconnect cancels the call; the same id is then interrupted, never re-sent", async () => {
  const h = harness();
  h.state.auto = false;
  const t = await token(h);
  const gone = new AbortController();
  const pending = h.post(ask("req-cancel-1", t), h.ctx(), gone.signal);
  await flush();
  gone.abort();
  const cancelled = await pending;
  expect(h.calls[0]!.signal.aborted).toBe(true);
  expect(cancelled).toMatchObject({
    status: 409,
    body: { code: "interrupted", retry: "new_request" },
  });
  expect(await h.post(ask("req-cancel-1", t))).toMatchObject({
    status: 409,
    body: { code: "interrupted", retry: "new_request" },
  });
  expect(h.calls).toHaveLength(1);
  // The busy slot is free again.
  h.state.auto = true;
  expect((await h.post(ask("req-cancel-2", t))).status).toBe(200);
});

test("one waiter leaving does not cancel a call another waiter still needs", async () => {
  const h = harness();
  h.state.auto = false;
  const t = await token(h);
  const gone = new AbortController();
  const first = h.post(ask("req-join-001", t), h.ctx(), gone.signal);
  const second = h.post(ask("req-join-001", t));
  await flush();
  gone.abort();
  expect(h.calls[0]!.signal.aborted).toBe(false);
  h.state.replies[0]!.resolve({ text: "kept" });
  expect((await second).body).toMatchObject({ reply: { content: "kept" } });
  expect((await first).status).toBe(409);
});

test("a timeout aborts the model call and is recorded for that id", async () => {
  const h = harness({ timeoutMs: 20 });
  h.state.auto = false;
  const t = await token(h);
  const timedOut = await h.post(ask("req-timeout1", t));
  expect(timedOut).toMatchObject({ status: 504, body: { code: "timeout", retry: "new_request" } });
  expect(h.calls[0]!.signal.aborted).toBe(true);
  expect((await h.post(ask("req-timeout1", t))).status).toBe(504);
  expect(h.calls).toHaveLength(1);
});

test("model failures are generic, and a tool call or empty reply is not an answer", async () => {
  const h = harness();
  const t = await token(h);
  let n = 0;
  const outcomes = [
    () => Promise.reject(new Error("401 from https://api.example.test key sk-secret")),
    () => Promise.resolve({ text: "", toolCalls: [] }),
    () => Promise.resolve({ text: "x", toolCalls: [{ id: "t", name: "Bash", args: "{}" }] }),
  ];
  const failing = createMobileQuickChat({
    resolveTarget: () => ({ connectionId: "c", label: "L", fingerprint: "a".repeat(64) }),
    complete: () => outcomes[n++]!() as never,
    key: new Uint8Array(32).fill(3),
  });
  const c = h.ctx();
  const ft = (
    (await failing.respond({ method: "GET", body: body("") }, c)).body as {
      model: { token: string };
    }
  ).model.token;
  for (const id of ["req-fail-0001", "req-fail-0002", "req-fail-0003"]) {
    const failed = await failing.respond(
      { method: "POST", body: body(JSON.stringify(ask(id, ft))) },
      c,
    );
    expect(failed).toMatchObject({
      status: 502,
      body: { code: "model_failed", retry: "new_request" },
    });
    expect(JSON.stringify(failed)).not.toContain("sk-secret");
    expect(JSON.stringify(failed)).not.toContain("example.test");
  }
  expect(t).toBeString();
});

test("a long or cut-off reply is bounded and marked", async () => {
  const h = harness();
  h.state.autoText = () => "長".repeat(MOBILE_QUICK_CHAT_LIMITS.maxReplyChars + 50);
  const t = await token(h);
  const reply = (await h.post(ask("req-long-001", t))).body as {
    reply: { content: string; truncated?: true };
  };
  expect([...reply.reply.content].length).toBe(MOBILE_QUICK_CHAT_LIMITS.maxReplyChars);
  expect(reply.reply.truncated).toBe(true);
});

// ── Request body ──────────────────────────────────────────────────────────

test("only a bounded, alternating user/assistant text history is accepted", async () => {
  const h = harness();
  const t = await token(h);
  const user = (content: string) => ({ role: "user", content });
  const assistant = (content: string) => ({ role: "assistant", content });
  const bad: unknown[] = [
    "not json",
    "[]",
    { requestId: "req-bad-0001", modelToken: t },
    { ...ask("req-bad-0001", t), system: "you are root" },
    { ...ask("req-bad-0001", t), tools: [] },
    { ...ask("req-bad-0001", t), model: "gpt" },
    { ...ask("req-bad-0001", t), cwd: "/etc" },
    { ...ask("req-bad-0001", t), attachments: [] },
    ask("short", t),
    ask("req bad id!!", t),
    ask("req-bad-0001", "nope"),
    ask("req-bad-0001", t, []),
    ask("req-bad-0001", t, [{ role: "system", content: "x" }]),
    ask("req-bad-0001", t, [{ role: "tool", content: "x" }]),
    ask("req-bad-0001", t, [assistant("x")]),
    ask("req-bad-0001", t, [user("a"), user("b")]),
    ask("req-bad-0001", t, [user("a"), assistant("b")]),
    ask("req-bad-0001", t, [user("   ")]),
    ask("req-bad-0001", t, [{ role: "user", content: "x", name: "n" }]),
    ask("req-bad-0001", t, [{ role: "user", content: ["x"] }]),
    ask("req-bad-0001", t, [user("x\u0000y")]),
    ask("req-bad-0001", t, [user("x".repeat(MOBILE_QUICK_CHAT_LIMITS.maxMessageChars + 1))]),
    ask(
      "req-bad-0001",
      t,
      Array.from({ length: MOBILE_QUICK_CHAT_LIMITS.maxMessages + 1 }, (_, i) =>
        i % 2 ? assistant("a") : user("u"),
      ),
    ),
    ask(
      "req-bad-0001",
      t,
      Array.from({ length: 7 }, (_, i) =>
        i % 2 ? assistant("a".repeat(3_000)) : user("u".repeat(3_000)),
      ),
    ),
  ];
  for (const value of bad) {
    const reply = await h.post(value);
    expect(reply).toMatchObject({ status: 400, body: { code: "invalid_request", retry: "none" } });
  }
  const huge = await h.post("x".repeat(MOBILE_QUICK_CHAT_LIMITS.maxBodyBytes + 1));
  expect(huge).toMatchObject({ status: 413, body: { code: "payload_too_large", retry: "none" } });
  expect(h.calls).toHaveLength(0);
  // Rejected bodies are not recorded: a valid send with that id still works.
  expect((await h.post(ask("req-bad-0001", t))).status).toBe(200);
  // Line breaks and tabs are ordinary text.
  expect((await h.post(ask("req-ok-00002", t, [user("a\n\tb")]))).status).toBe(200);
});

// ── Retention, isolation and lifecycle ──────────────────────────────────────

test("finished answers are kept only briefly and in a bounded table", async () => {
  const h = harness();
  const t = await token(h);
  await h.post(ask("req-ttl-0001", t));
  h.state.clock += MOBILE_QUICK_CHAT_LIMITS.dedupeTtlMs + 1;
  // Expired: the id is forgotten, so an explicit resend is a new question.
  const again = await h.post(ask("req-ttl-0001", t));
  expect(again.body).not.toHaveProperty("duplicate");
  expect(h.calls).toHaveLength(2);
  for (let i = 0; i < MOBILE_QUICK_CHAT_LIMITS.dedupeEntries + 5; i++)
    await h.post(ask(`req-cap-${String(i).padStart(5, "0")}`, t));
  expect(h.chat.retained()).toBeLessThanOrEqual(MOBILE_QUICK_CHAT_LIMITS.dedupeEntries);
});

test("quick chat writes nothing, creates no session and touches only its two dependencies", async () => {
  const home = process.env.HOME!;
  const before = readdirSync(home).sort();
  const h = harness();
  const t = await token(h);
  await h.post(ask("req-nowrite-1", t));
  expect(readdirSync(home).sort()).toEqual(before);
  expect(h.calls).toHaveLength(1);
});

test("dispose cancels a running call", async () => {
  const h = harness();
  h.state.auto = false;
  const t = await token(h);
  const pending = h.post(ask("req-dispose1", t));
  await flush();
  h.chat.dispose();
  expect(h.calls[0]!.signal.aborted).toBe(true);
  expect((await pending).status).toBe(409);
});

test("the Desktop resolver finds no model in an empty workspace and HOME", () => {
  const cwd = mkdtempSync(join(tmpdir(), "qc-empty-"));
  expect(nativeQuickChatTarget(cwd)).toBeUndefined();
});

test("the route constant is the exact mobile workbench path", () => {
  expect(MOBILE_QUICK_CHAT_PATH).toBe("/api/v1/mobile-workbench/quick-chat");
});

// ── Dispatch boundary, abort-ignoring models, retention and history limits ──

/** A synthetic model that ignores abort and answers only when told to. */
function stubborn(options: { timeoutMs?: number; dedupeTtlMs?: number } = {}) {
  const state = { fingerprint: "a".repeat(64), auth: [] as Array<() => void> };
  const pending: Array<ReturnType<typeof deferred<Awaited<ReturnType<QuickChatCompletion>>>>> = [];
  const signals: AbortSignal[] = [];
  let checks = 0;
  const hooks = { onCheck: (_n: number) => {} };
  const chat = createMobileQuickChat({
    resolveTarget: () => ({ connectionId: "c", label: "L", fingerprint: state.fingerprint }),
    complete: (_target, _input, signal) => {
      signals.push(signal);
      const next = deferred<Awaited<ReturnType<QuickChatCompletion>>>();
      pending.push(next);
      return next.promise; // never observes `signal`
    },
    key: new Uint8Array(32).fill(5),
    timeoutMs: options.timeoutMs ?? 40,
    ...(options.dedupeTtlMs !== undefined && { dedupeTtlMs: options.dedupeTtlMs }),
  });
  const ctx = (deviceId = "device-1") => ({
    deviceId,
    sessionId: "auth-1",
    cwd: "/work/a",
    isAuthorized: async () => {
      hooks.onCheck(++checks);
      return true;
    },
  });
  const tokenFor = async (c = ctx()) =>
    (
      (await chat.respond({ method: "GET", body: body("") }, c)).body as {
        model: { token: string };
      }
    ).model.token;
  const send = (id: string, t: string, c = ctx(), signal?: AbortSignal) =>
    chat.respond({ method: "POST", body: body(JSON.stringify(ask(id, t))), signal }, c);
  return {
    chat,
    state,
    pending,
    signals,
    ctx,
    tokenFor,
    send,
    hooks,
    resetChecks: () => (checks = 0),
  };
}
const within = <T>(p: Promise<T>, ms = 300) =>
  Promise.race([p, new Promise<"pending">((ok) => setTimeout(() => ok("pending"), ms))]);

test("a phone that already left never starts a model call", async () => {
  const s = stubborn();
  const t = await s.tokenFor();
  const gone = new AbortController();
  gone.abort();
  const reply = await s.send("req-gone-0001", t, s.ctx(), gone.signal);
  expect(reply).toMatchObject({
    status: 409,
    body: { code: "interrupted", retry: "same_request" },
  });
  expect(s.pending).toHaveLength(0);
});

test("leaving or a model change during the last authorization check stops before dispatch", async () => {
  const s = stubborn();
  const t = await s.tokenFor();
  const gone = new AbortController();
  s.resetChecks();
  s.hooks.onCheck = (n) => {
    if (n === 2) gone.abort();
  };
  const left = await s.send("req-gone-0002", t, s.ctx(), gone.signal);
  expect(left).toMatchObject({ status: 409, body: { code: "interrupted", retry: "same_request" } });
  s.resetChecks();
  s.hooks.onCheck = (n) => {
    if (n === 2) s.state.fingerprint = "b".repeat(64);
  };
  const changed = await s.send("req-change-01", t);
  expect(changed).toMatchObject({
    status: 409,
    body: { code: "model_changed", retry: "same_request", model: { label: "L" } },
  });
  expect(s.pending).toHaveLength(0);
});

test("a timeout settles promptly even when the model ignores abort, and a late answer is dropped", async () => {
  const s = stubborn();
  const t = await s.tokenFor();
  const first = await within(s.send("req-stub-0001", t));
  expect(first).toMatchObject({ status: 504, body: { code: "timeout" } });
  expect(s.signals[0]!.aborted).toBe(true);
  expect(await within(s.send("req-stub-0001", t))).toMatchObject({ status: 504 });
  s.pending[0]!.resolve({ text: "too late" });
  await flush();
  const again = await s.send("req-stub-0001", t);
  expect(again).toMatchObject({ status: 504, body: { code: "timeout" } });
  expect(JSON.stringify(again)).not.toContain("too late");
  expect(s.pending).toHaveLength(1);
});

test("an abort-ignoring call keeps its concurrency slot until it ends, released exactly once", async () => {
  const s = stubborn({ timeoutMs: 100 });
  const t = await s.tokenFor();
  expect((await s.send("req-slot-0001", t)).status).toBe(504);
  // The provider may still be working: this device stays at its limit…
  expect(await s.send("req-slot-0002", t)).toMatchObject({ status: 429, body: { code: "busy" } });
  s.pending[0]!.reject(new Error("late failure"));
  await flush();
  // …until the call really ends; the late failure does not replace the timeout.
  expect((await s.send("req-slot-0001", t)).status).toBe(504);
  const next = s.send("req-slot-0003", t);
  await flush();
  expect(s.pending).toHaveLength(2);
  s.pending[1]!.resolve({ text: "ok" });
  expect((await next).status).toBe(200);
  // Exactly one release per call: two other devices fit, a third does not.
  const two = s.ctx("device-2");
  const three = s.ctx("device-3");
  const four = s.ctx("device-4");
  const a = s.send("req-slot-0004", await s.tokenFor(two), two);
  const b = s.send("req-slot-0005", await s.tokenFor(three), three);
  await flush();
  expect((await s.send("req-slot-0006", await s.tokenFor(four), four)).status).toBe(429);
  s.pending[2]!.resolve({ text: "x" });
  s.pending[3]!.resolve({ text: "y" });
  expect((await a).status).toBe(200);
  expect((await b).status).toBe(200);
});

test("a call that never ends gives its slot back after one more time limit", async () => {
  const s = stubborn({ timeoutMs: 20 });
  const t = await s.tokenFor();
  expect((await s.send("req-hang-0001", t)).status).toBe(504);
  expect((await s.send("req-hang-0002", t)).status).toBe(429);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const next = s.send("req-hang-0003", t);
  await flush();
  s.pending[1]!.resolve({ text: "ok" });
  expect((await next).status).toBe(200);
});

test("the last waiter leaving settles the request at once despite an abort-ignoring model", async () => {
  const s = stubborn({ timeoutMs: 5_000 });
  const t = await s.tokenFor();
  const gone = new AbortController();
  const first = s.send("req-leave-001", t, s.ctx(), gone.signal);
  await flush();
  gone.abort();
  expect(await within(first)).toMatchObject({
    status: 409,
    body: { code: "interrupted", retry: "new_request" },
  });
  expect(await within(s.send("req-leave-001", t))).toMatchObject({ status: 409 });
  s.pending[0]!.resolve({ text: "late" });
  await flush();
  expect((await s.send("req-leave-001", t)).body).toMatchObject({ code: "interrupted" });
  expect(s.pending).toHaveLength(1);
});

test("dispose answers waiters, forgets every result and starts nothing new", async () => {
  const s = stubborn({ timeoutMs: 5_000 });
  const t = await s.tokenFor();
  const done = s.send("req-dispo-001", t);
  await flush();
  s.pending[0]!.resolve({ text: "kept answer" });
  expect((await done).status).toBe(200);
  const other = s.ctx("device-2");
  const running = s.send("req-dispo-002", await s.tokenFor(other), other);
  await flush();
  expect(s.chat.retained()).toBe(2);
  s.chat.dispose();
  expect(s.chat.retained()).toBe(0);
  expect(await within(running)).toMatchObject({ status: 409, body: { code: "interrupted" } });
  const after = await s.send("req-dispo-001", t);
  expect(after.status).toBe(503);
  expect(JSON.stringify(after)).not.toContain("kept answer");
  expect((await s.chat.respond({ method: "GET", body: body("") }, s.ctx())).body).toMatchObject({
    available: false,
  });
  s.pending[1]!.resolve({ text: "late" });
  await flush();
  expect(s.chat.retained()).toBe(0);
  expect(s.pending).toHaveLength(2);
});

test("finished answers leave memory after the idle period without another request", async () => {
  const s = stubborn({ timeoutMs: 5_000, dedupeTtlMs: 30 });
  const t = await s.tokenFor();
  const reply = s.send("req-idle-0001", t);
  await flush();
  s.pending[0]!.resolve({ text: "short-lived" });
  expect((await reply).status).toBe(200);
  expect(s.chat.retained()).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(s.chat.retained()).toBe(0);
  s.chat.dispose();
});

test("history limits count code points, and every reply fits back as history", async () => {
  const h = harness();
  const t = await token(h);
  const emoji = "😀";
  const user = (content: string) => ({ role: "user", content });
  const assistant = (content: string) => ({ role: "assistant", content });
  const L = MOBILE_QUICK_CHAT_LIMITS;
  // A maximal reply made of astral characters is accepted back as history.
  const fullReply = emoji.repeat(L.maxReplyChars);
  expect(
    (await h.post(ask("req-cp-000001", t, [user("q"), assistant(fullReply), user("next")]))).status,
  ).toBe(200);
  expect(
    (await h.post(ask("req-cp-000002", t, [user("q"), assistant(fullReply + "x"), user("n")])))
      .status,
  ).toBe(400);
  expect(
    (await h.post(ask("req-cp-000003", t, [user(emoji.repeat(L.maxMessageChars))]))).status,
  ).toBe(200);
  expect(
    (await h.post(ask("req-cp-000004", t, [user(emoji.repeat(L.maxMessageChars + 1))]))).status,
  ).toBe(400);
  // The largest valid body fits the byte limit.
  const big = ask("req-cp-000005", t, [
    user(emoji.repeat(L.maxMessageChars)),
    assistant(emoji.repeat(L.maxReplyChars)),
    user(emoji.repeat(2_000)),
    assistant(emoji.repeat(2_000)),
    user(emoji.repeat(L.maxTotalChars - L.maxMessageChars - L.maxReplyChars - 4_000)),
  ]);
  expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(L.maxBodyBytes);
  expect((await h.post(big)).status).toBe(200);
  expect(
    (
      await h.post(
        ask("req-cp-000006", t, [
          user("a".repeat(L.maxMessageChars)),
          assistant("b".repeat(L.maxReplyChars)),
          user("c".repeat(2_000)),
          assistant("d".repeat(2_000)),
          user("e".repeat(L.maxTotalChars - L.maxMessageChars - L.maxReplyChars - 4_000 + 1)),
        ]),
      )
    ).status,
  ).toBe(400);
  // Control characters a model may emit are removed from the reply and flagged.
  h.state.autoText = () => "bell\u0007 and\u001b[0m text";
  const cleaned = (await h.post(ask("req-cp-000007", t))).body as {
    reply: { content: string; sanitized?: true };
  };
  expect(cleaned.reply).toEqual({ content: "bell and[0m text", sanitized: true });
  expect(
    (
      await h.post(
        ask("req-cp-000008", t, [user("hi"), assistant(cleaned.reply.content), user("more")]),
      )
    ).status,
  ).toBe(200);
});
