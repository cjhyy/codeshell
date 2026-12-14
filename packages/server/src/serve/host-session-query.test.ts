import { expect, test } from "bun:test";
import type { OutputJournalOptions, OutputJournalPage } from "@cjhyy/code-shell-core/internal";
import { HubStreamCoverage } from "../hub/stream-coverage.js";
import { replyToHostSessionQuery, type HostSessionStorage } from "./host-session-query.js";

const cwd = "/hub/workspace";
const page = (overrides: Partial<OutputJournalPage> = {}): OutputJournalPage => ({
  version: 1,
  status: "unavailable",
  frames: [],
  complete: true,
  ...overrides,
});

/** Pure-memory Session storage: no directory, journal file or process. */
function storage(
  sessions: Record<
    string,
    { cwd?: string; transcript?: unknown[]; journal?: OutputJournalPage; broken?: boolean }
  >,
) {
  const journalReads: Array<{ sessionId: string; options?: OutputJournalOptions }> = [];
  const value: HostSessionStorage = {
    readState(sessionId) {
      const session = sessions[sessionId];
      if (!session) return undefined;
      if (session.broken)
        throw Object.assign(new Error("Session record is corrupt"), { status: 500 });
      return { sessionId, cwd: session.cwd ?? cwd, status: "active", turnCount: 1 } as never;
    },
    readTranscript: (sessionId) => sessions[sessionId]?.transcript?.slice() ?? [],
    readJournal(sessionId, options) {
      journalReads.push({ sessionId, options });
      return sessions[sessionId]?.journal ?? page();
    },
    readLegacyBase: (sessionId) => ({
      complete: true,
      events: (sessions[sessionId]?.transcript ?? []).slice(0, 1),
    }),
  };
  return { value, journalReads };
}

async function ask(
  params: Record<string, unknown>,
  context: Parameters<typeof replyToHostSessionQuery>[1],
) {
  const reply = replyToHostSessionQuery({ id: "q", method: "agent/query", params }, context);
  if (reply === undefined) return undefined;
  return JSON.parse(await reply) as { result?: any; error?: { code: number; message: string } };
}

const durable = [
  { id: "meta", type: "session_meta" },
  {
    id: "user",
    type: "message",
    data: { role: "user", content: "hello", clientMessageId: "input-a" },
  },
];

test("a running Session is answered from durable storage with an explicit live-not-retained marker", async () => {
  const coverage = new HubStreamCoverage();
  const { value } = storage({ live: { transcript: durable } });
  coverage.begin("live", "serve-1-1", false);
  coverage.append("live", { type: "session_user_message", clientMessageId: "input-a" });
  const published = coverage.append("live", { type: "text_delta", text: "partial" });
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage,
    isRunning: () => true,
    list: () => [],
  };
  const reply = await ask({ type: "session_detail", sessionId: "live" }, context);
  expect(reply?.error).toBeUndefined();
  expect(reply?.result.data.transcript).toEqual(durable);
  expect(reply?.result.data.running).toBe(true);
  expect(reply?.result.data.liveStream).toEqual({ events: [], truncated: true });
  expect(reply?.result.data.streamCursor).toEqual(published);
  // A notification published after the snapshot is strictly newer than its cursor.
  expect(coverage.append("live", { type: "text_delta", text: "more" }).sequence).toBeGreaterThan(
    reply?.result.data.streamCursor.sequence,
  );
  coverage.finish("live", "serve-1-1");
  const idle = await ask(
    { type: "session_detail", sessionId: "live" },
    { ...context, isRunning: () => false },
  );
  expect(idle?.result.data.liveStream).toBeUndefined();
  expect(idle?.result.data.transcript).toEqual(durable);
  expect(idle?.result.data.running).toBe(false);
});

test("a new Session before its first state write gets a running placeholder, never a replay", async () => {
  const coverage = new HubStreamCoverage();
  const { value } = storage({});
  coverage.begin("fresh", "serve-1-1", true);
  coverage.append("fresh", { type: "session_user_message", clientMessageId: "first" });
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage,
    isRunning: () => true,
    list: () => [],
  };
  const reply = await ask({ type: "session_detail", sessionId: "fresh" }, context);
  expect(reply?.result.data).toMatchObject({
    state: { sessionId: "fresh", cwd, status: "active", turnCount: 0 },
    transcript: [],
    running: true,
    liveStream: { events: [], truncated: true },
    streamCursor: { sequence: 1 },
  });
  // The placeholder is limited to a tracked, running, empty-baseline Session.
  expect(
    (
      await ask(
        { type: "session_detail", sessionId: "fresh" },
        { ...context, isRunning: () => false },
      )
    )?.error?.code,
  ).toBe(-32001);
  coverage.begin("existing", "serve-1-2", false);
  expect((await ask({ type: "session_detail", sessionId: "existing" }, context))?.error?.code).toBe(
    -32001,
  );
  expect(
    (await ask({ type: "session_detail", sessionId: "untracked" }, context))?.error?.code,
  ).toBe(-32001);
});

test("corrupt or foreign storage never becomes an empty placeholder", async () => {
  const coverage = new HubStreamCoverage();
  const { value } = storage({ broken: { broken: true }, foreign: { cwd: "/elsewhere" } });
  coverage.begin("broken", "r1", true);
  coverage.begin("foreign", "r2", true);
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage,
    isRunning: () => true,
    list: () => [],
  };
  expect(
    (await ask({ type: "session_detail", sessionId: "broken" }, context))?.error,
  ).toMatchObject({
    code: -32001,
    message: "Session record is corrupt",
  });
  expect((await ask({ type: "session_detail", sessionId: "foreign" }, context))?.error?.code).toBe(
    -32001,
  );
  expect((await ask({ type: "session_detail", sessionId: "" }, context))?.error?.code).toBe(-32602);
});

test("output recovery answers the exact legacy base with the journal, independent of run tracking", async () => {
  const coverage = new HubStreamCoverage();
  const journal = page({ status: "ok", legacyBaseThroughEventId: "meta", coverageIdentity: "inc" });
  const { value } = storage({ journaled: { transcript: durable, journal } });
  coverage.begin("journaled", "r", false);
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage,
    isRunning: () => true,
    list: () => [],
  };
  const reply = await ask(
    { type: "session_detail", sessionId: "journaled", outputRecovery: true },
    context,
  );
  expect(reply?.result.data.outputJournal).toEqual(journal);
  expect(reply?.result.data.legacyBaseComplete).toBe(true);
  expect(reply?.result.data.transcript).toEqual(durable.slice(0, 1));
  expect(reply?.result.data.outputCoverage).toMatchObject({ unpaired: false, inputIds: [] });
});

test("coverage freezes the real journal head and reports a broken journal as unpaired", async () => {
  const coverage = new HubStreamCoverage();
  const { value, journalReads } = storage({
    empty: {},
    ok: { journal: page({ status: "ok", through: "head-cursor" }) },
    broken: { journal: page({ status: "incomplete" }) },
  });
  const context = { storage: value, workspaceCwd: cwd, coverage, list: () => [] };
  expect(
    (await ask({ type: "output_coverage", sessionId: "empty" }, context))?.result.data,
  ).toMatchObject({ unpaired: false });
  expect(
    (await ask({ type: "output_coverage", sessionId: "ok" }, context))?.result.data,
  ).toMatchObject({
    unpaired: false,
    outputCursor: "head-cursor",
  });
  expect(
    (await ask({ type: "output_coverage", sessionId: "broken" }, context))?.result.data.unpaired,
  ).toBe(true);
  expect(journalReads.every((read) => read.options?.maxFrames === 1)).toBe(true);
  await ask(
    {
      type: "output_journal",
      sessionId: "ok",
      after: "a",
      through: "b",
      maxFrames: 3,
      maxBytes: 9,
    },
    context,
  );
  expect(journalReads.at(-1)).toEqual({
    sessionId: "ok",
    options: { after: "a", through: "b", maxFrames: 3, maxBytes: 9 },
  });
});

test("the session list keeps its projection and other methods fall through", async () => {
  const { value } = storage({});
  const rows = [
    {
      sessionId: "s",
      cwd,
      startedAt: 1,
      model: "m",
      status: "idle",
      turnCount: 2,
      lastActiveAt: 3,
      title: "T",
      preview: "hi",
    },
  ];
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage: undefined,
    list: () => rows as never,
  };
  expect((await ask({ type: "sessions" }, context))?.result).toEqual({
    type: "sessions",
    data: [
      {
        sessionId: "s",
        cwd,
        startedAt: 1,
        model: "m",
        status: "idle",
        turnCount: 2,
        lastActiveAt: 3,
        title: "T",
        preview: "hi",
      },
    ],
  });
  expect(await ask({ type: "other" }, context)).toBeUndefined();
  expect(
    replyToHostSessionQuery({ method: "agent/query", params: { type: "sessions" } }, context),
  ).toBeUndefined();
});

test("the durable-prefix hint is published only when the Hub can prove it", async () => {
  const { value } = storage({
    plain: { transcript: durable },
    journaled: { transcript: durable, journal: page({ status: "ok", through: "c1" }) },
    broken: { transcript: durable, journal: page({ status: "incomplete" }) },
  });
  const detail = async (
    sessionId: string,
    setup: (coverage: HubStreamCoverage) => void,
    running = true,
    outputRecovery = true,
  ) => {
    const coverage = new HubStreamCoverage();
    setup(coverage);
    const reply = await ask(
      { type: "session_detail", sessionId, ...(outputRecovery ? { outputRecovery: true } : {}) },
      { storage: value, workspaceCwd: cwd, coverage, isRunning: () => running, list: () => [] },
    );
    return reply?.result?.data;
  };
  const tracked = (id: string) => (coverage: HubStreamCoverage) => {
    coverage.begin(id, "run", false);
    coverage.append(id, { type: "text_delta", text: "live only" });
  };
  // Proven: tracked running run, no journal, clean proof, durable state read.
  for (const recovery of [true, false]) {
    const proven = await detail("plain", tracked("plain"), true, recovery);
    expect(proven.liveTailPending).toBe(true);
    expect(proven.liveStream).toEqual({ events: [], truncated: true });
    expect(proven.transcript).toEqual(durable);
  }
  // Not proven: idle, untracked, journal head present or broken.
  expect((await detail("plain", tracked("plain"), false)).liveTailPending).toBeUndefined();
  expect((await detail("plain", () => {})).liveTailPending).toBeUndefined();
  expect((await detail("journaled", tracked("journaled"))).liveTailPending).toBeUndefined();
  expect((await detail("broken", tracked("broken"))).liveTailPending).toBeUndefined();
  // Not proven: unpaired visible output or an accepted input without its anchor.
  const unpaired = await detail("plain", (coverage) => {
    coverage.begin("plain", "run", false);
    coverage.append("plain", { type: "tool_use_start", toolUseId: "t" });
  });
  expect(unpaired.outputCoverage.unpaired).toBe(true);
  expect(unpaired.liveTailPending).toBeUndefined();
  const pendingInput = await detail("plain", (coverage) => {
    coverage.begin("plain", "run", false);
    coverage.append("plain", { type: "session_user_message", clientMessageId: "input-b" });
  });
  expect(pendingInput.outputCoverage.inputIds).toEqual(["input-b"]);
  expect(pendingInput.liveTailPending).toBeUndefined();
  // Not proven: a committed journal cursor was seen live, even if the head now misses.
  const cursored = await detail("plain", (coverage) => {
    coverage.begin("plain", "run", false);
    coverage.append("plain", { type: "session_title", outputCursor: "not-a-valid-cursor" });
  });
  expect(cursored.liveTailPending).toBeUndefined();
});

test("a first-run placeholder never carries the durable-prefix hint", async () => {
  const coverage = new HubStreamCoverage();
  const { value } = storage({});
  coverage.begin("fresh", "run", true);
  const reply = await ask(
    { type: "session_detail", sessionId: "fresh", outputRecovery: true },
    { storage: value, workspaceCwd: cwd, coverage, isRunning: () => true, list: () => [] },
  );
  expect(reply?.result.data.running).toBe(true);
  expect(reply?.result.data.liveStream).toEqual({ events: [], truncated: true });
  expect(reply?.result.data.liveTailPending).toBeUndefined();
});

test("an unretained live tail is warned about while running and read back once the run settles", async () => {
  // In-memory counterpart of the Hub smoke's cancel/read-back check, for a
  // Worker without a journal: storage advances underneath the Hub.
  const sessions: Record<string, { transcript: unknown[] }> = {
    legacy: { transcript: durable.slice() },
  };
  const { value } = storage(sessions);
  const coverage = new HubStreamCoverage();
  let running = true;
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage,
    isRunning: () => running,
    list: () => [],
  };
  coverage.begin("legacy", "run", false);
  coverage.append("legacy", { type: "text_delta", text: "Waiting for " });
  const during = (await ask({ type: "session_detail", sessionId: "legacy" }, context))?.result.data;
  expect(during.liveStream).toEqual({ events: [], truncated: true });
  expect(during.liveTailPending).toBe(true);
  expect(during.transcript).toEqual(durable);
  coverage.append("legacy", { type: "text_delta", text: "cancellation." });
  const reply = {
    id: "reply",
    type: "message",
    data: { role: "assistant", content: "Waiting for cancellation." },
  };
  sessions.legacy!.transcript.push(reply);
  coverage.finish("legacy", "run");
  running = false;
  const after = (await ask({ type: "session_detail", sessionId: "legacy" }, context))?.result.data;
  expect(after.running).toBe(false);
  expect(after.liveStream).toBeUndefined();
  expect(after.liveTailPending).toBeUndefined();
  expect(after.transcript).toEqual([...durable, reply]);
  const users = after.transcript.filter((record: any) => record.data?.role === "user");
  expect(users.map((record: any) => record.data.clientMessageId)).toEqual(["input-a"]);
});

test("a Session owned by the Session input protocol is marked in its detail answer", async () => {
  const { value } = storage({ web: { transcript: durable }, desktop: { transcript: durable } });
  const context = {
    storage: value,
    workspaceCwd: cwd,
    coverage: undefined,
    inputProtocol: (sessionId: string) => (sessionId === "web" ? ("session-v2" as const) : undefined),
    list: () => [],
  };
  const web = await ask({ type: "session_detail", sessionId: "web" }, context);
  expect(web?.result.data.inputProtocol).toBe("session-v2");
  const desktop = await ask({ type: "session_detail", sessionId: "desktop" }, context);
  expect(desktop?.result.data).not.toHaveProperty("inputProtocol");
});
