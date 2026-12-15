import { expect, test } from "bun:test";
import { QuickChat, contextFor, type Question, type QuickReply } from "../src/quick-chat";

const model = { label: "Atlas", token: "a".repeat(22) };
const replacement = { ...model, token: "b".repeat(22) };
const limits = {
  maxMessageChars: 4000,
  maxReplyChars: 6000,
  maxMessages: 12,
  maxTotalChars: 16000,
  timeoutMs: 60000,
  maxBodyBytes: 98304,
  dedupeTtlMs: 600000,
  dedupeEntries: 64,
  maxReplyTokens: 1024,
};
const ready = { status: 200, body: { schemaVersion: 1, available: true, model, limits } };
const ok = ({ requestId }: Question, content = "result") => ({
  status: 200,
  body: { schemaVersion: 1, requestId, model, reply: { content } },
});
function deferred() {
  let resolve!: (reply: QuickReply) => void;
  const promise = new Promise<QuickReply>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function setup(
  answer: (q: Question, signal: AbortSignal) => QuickReply | Promise<QuickReply> = (q) => ok(q),
) {
  let id = 0;
  const chat = new QuickChat(() => "fixture-" + ++id);
  const posts: Question[] = [];
  const request = async (signal: AbortSignal, q?: Question) => {
    if (!q) return ready;
    posts.push(q);
    return answer(q, signal);
  };
  await chat.connect(request);
  chat.edit("draft");
  return { chat, posts, request };
}

test("schema, model and bounds must be confirmed on this connection", async () => {
  const { chat, posts } = await setup();
  for (const patch of [
    { schemaVersion: 2 },
    { model: { ...model, token: "bad" } },
    { model: { ...model, label: " " } },
    { limits: { ...limits, maxMessages: 8 } },
    { available: false },
  ]) {
    await chat.connect(async () => ({ status: 200, body: { ...ready.body, ...patch } }));
    await chat.send();
    expect(chat.snapshot().status).toBe("error");
  }
  await chat.connect(async () => ({ status: 404, body: {} }));
  expect(chat.snapshot().status).toBe("unsupported");
  await chat.connect(async () => ({
    status: 200,
    body: { schemaVersion: 1, available: false, reason: "model_unavailable" },
  }));
  expect(chat.snapshot().status).toBe("unavailable");
  expect(chat.snapshot().draft).toBe("draft");
  expect(posts).toHaveLength(0);
});

test("validate raw code points without trimming, rewriting, splitting pairs or dropping displayed turns", async () => {
  const { chat, posts } = await setup((q) => ok(q, "🙂".repeat(6000)));
  for (const draft of ["\t \n", "\u0000hello", "a\u000bb", "x\u007f", "🌊".repeat(4001)]) {
    chat.edit(draft);
    await chat.send();
    expect(chat.snapshot().draft).toBe(draft);
  }
  expect(posts.length).toBe(0);
  const question = "🌊".repeat(4000);
  chat.edit(question);
  await chat.send();
  chat.edit(" 文\t字\n");
  await chat.send();
  expect(posts[1].messages.map((m) => m.content)).toEqual([
    question,
    "🙂".repeat(6000),
    " 文\t字\n",
  ]);
  chat.edit("another");
  expect(contextFor(chat.snapshot()).shortened).toBe(true);
  await chat.send();
  expect(posts[2].messages.map((m) => m.content)).toEqual([
    " 文\t字\n",
    "🙂".repeat(6000),
    "another",
  ]);
  expect(chat.snapshot().turns.length).toBe(3);
  expect(chat.snapshot().turns[0].question).toBe(question);
});

test("keep the last five whole turns and annotate sanitized, truncated and duplicate replies once", async () => {
  const { chat, posts } = await setup((q) => ({
    status: 200,
    body: {
      ...ok(q).body,
      duplicate: true,
      reply: { content: "clean", sanitized: true, truncated: true },
    },
  }));
  for (let i = 0; i < 7; i++) {
    chat.edit("question " + i);
    await chat.send();
  }
  expect(posts[6].messages.length).toBe(11);
  expect(posts[6].messages.slice(0, 2)).toEqual([
    { role: "user", content: "question 1" },
    { role: "assistant", content: "clean" },
  ]);
  expect(chat.snapshot().turns.length).toBe(7);
  expect(chat.snapshot().turns[6]).toMatchObject({
    sanitized: true,
    truncated: true,
    duplicate: true,
    shortened: true,
  });
});

test("reject late receipts after cancellation, clear, disconnect, disposal or another connection", async () => {
  for (const stop of ["cancel", "clear", "disconnect", "dispose"] as const) {
    const held = deferred();
    let active: AbortSignal | undefined;
    const { chat, posts } = await setup((_, signal) => {
      active = signal;
      return held.promise;
    });
    const pending = chat.send();
    await chat.send();
    chat.edit("racing edit");
    expect(posts).toHaveLength(1);
    expect(chat.snapshot().draft).toBe("draft");
    chat[stop]();
    expect(active?.aborted).toBe(true);
    held.resolve(ok(posts[0]));
    await pending;
    expect(chat.snapshot().turns).toEqual([]);
    const kept = stop === "cancel" || stop === "disconnect";
    expect(chat.snapshot().draft).toBe(kept ? "draft" : "");
    if (kept) expect(chat.snapshot().uncertain).toBe(true);
    if (stop === "dispose") expect(chat.snapshot().model).toBeUndefined();
  }
});

test("reconnect checks the same-named model again and cannot accept old A → B → A reads", async () => {
  const held = deferred();
  const { chat, posts, request } = await setup();
  const pending = chat.connect(() => held.promise);
  await chat.connect(async () => ({ status: 200, body: { ...ready.body, model: replacement } }));
  await chat.connect(request);
  held.resolve({ status: 404, body: {} });
  await pending;
  expect(chat.snapshot().model).toEqual(model);
  expect(chat.snapshot().changed).toBe(true);
  await chat.send();
  expect(posts).toHaveLength(0);
  chat.confirm();
  expect(posts).toHaveLength(0);
  await chat.send();
  expect(posts[0].modelToken).toBe(model.token);
});

test("only an unchanged, manually retried pre-dispatch failure may reuse an id", async () => {
  for (const [status, code] of [
    [429, "busy"],
    [409, "interrupted"],
    [503, "model_unavailable"],
  ] as const) {
    const { chat, posts } = await setup(() => ({ status, body: { code, retry: "same_request" } }));
    await chat.send();
    await chat.refresh();
    expect(posts.length).toBe(1);
    await chat.send();
    expect(posts[0]).toEqual(posts[1]);
    chat.edit("revision");
    await chat.refresh();
    await chat.send();
    expect(posts[2].requestId).not.toBe(posts[1].requestId);
  }
});

test("model changes before and during dispatch require a separate explicit decision", async () => {
  for (const retry of ["same_request", "new_request"]) {
    const { chat, posts } = await setup(() => ({
      status: 409,
      body: { code: "model_changed", retry, model: replacement },
    }));
    await chat.send();
    expect(chat.snapshot().changed).toBe(true);
    expect(chat.snapshot().draft).toBe("draft");
    if (retry === "new_request") {
      expect(chat.snapshot().uncertain).toBe(true);
      expect(chat.snapshot().status).toBe("error");
      await chat.refresh();
    } else expect(chat.snapshot().model).toEqual(replacement);
    await chat.send();
    expect(posts.length).toBe(1);
    chat.confirm();
    expect(posts.length).toBe(1);
    await chat.send();
    expect(posts[1].requestId).not.toBe(posts[0].requestId);
  }
});

test("network errors, uncertain failures and mismatched receipts block any replay", async () => {
  const outcomes = [
    { status: 409, body: { code: "interrupted", retry: "new_request" } },
    { status: 502, body: { code: "model_failed", retry: "new_request" } },
    { status: 504, body: { code: "timeout", retry: "new_request" } },
    { status: 502, body: { code: "busy", retry: "same_request" } },
    { status: 200, body: null },
    ...[
      { requestId: "stale-id" },
      { model: replacement },
      { schemaVersion: 0 },
      { reply: { content: "x".repeat(6001) } },
      { reply: { content: "x\u0000" } },
      { duplicate: "yes" },
    ].map((patch) => ({
      status: 200,
      body: { schemaVersion: 1, model, requestId: "fixture-1", reply: { content: "ok" }, ...patch },
    })),
    undefined,
  ];
  for (const outcome of outcomes) {
    const { chat, posts } = await setup(() => {
      if (!outcome) throw Error("offline");
      return outcome;
    });
    await chat.send();
    expect(chat.snapshot()).toMatchObject({ draft: "draft", turns: [], uncertain: true });
    chat.edit("edited");
    await chat.send();
    expect(posts.length).toBe(1);
    chat.confirm();
    await chat.send();
    expect(posts[1].requestId).not.toBe(posts[0].requestId);
  }
});

test("malformed or oversized input remains editable and request conflicts never reuse the id", async () => {
  for (const [status, code] of [
    [400, "invalid_request"],
    [413, "payload_too_large"],
    [409, "request_conflict"],
  ] as const) {
    const { chat, posts } = await setup(() => ({ status, body: { code, retry: "none" } }));
    await chat.send();
    expect(chat.snapshot().draft).toBe("draft");
    expect(chat.snapshot().issue).toBe(status === 409 ? "conflict" : "invalid");
    if (status !== 409) await chat.send();
    expect(posts.length).toBe(1);
    chat.edit("revised");
    await chat.send();
    expect(posts[1].requestId).not.toBe(posts[0].requestId);
  }
});

test("a held response cannot erase a newer draft or overwrite a later receipt", async () => {
  const first = deferred();
  const { chat, posts } = await setup((q) =>
    q.requestId === "fixture-1" ? first.promise : ok(q, "new response"),
  );
  const pending = chat.send();
  chat.cancel();
  chat.confirm();
  chat.edit("second");
  await chat.send();
  chat.edit("third");
  first.resolve(ok(posts[0], "late response"));
  await pending;
  expect(chat.snapshot().turns.map((t) => t.answer)).toEqual(["new response"]);
  expect(chat.snapshot().draft).toBe("third");
});
