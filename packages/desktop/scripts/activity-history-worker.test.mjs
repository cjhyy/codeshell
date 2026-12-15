// Real worker-thread suite for the Activity history worker, moved from
// src/main/activity-history-worker.test.ts (assertions unchanged; the client's
// queueing/ref/shutdown contract stays there with a fake worker). See
// main-worker-suite.mjs for why it runs under node --test.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SessionManager, UsageLedger } from "@cjhyy/code-shell-core";
import { PET_MANAGER_TOOL_CATALOG } from "@cjhyy/code-shell-pet/capability";
import { listDiskSessions } from "@cjhyy/code-shell-server/storage";
import { RoomManager } from "@cjhyy/code-shell-server/mobile-remote";
import { ModelTraceStore } from "@cjhyy/code-shell-core/internal";
import { compileMainModules } from "./main-worker-suite.mjs";

const cleanup = [];
const workers = [];
after(async () => {
  // A failed assertion must not leave a worker thread keeping Node alive.
  await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
  for (const remove of cleanup.splice(0)) remove();
});

test("real history scans leave the caller responsive and retain validation, ownership and policy ordering", async () => {
  const compiled = await compileMainModules([
    "activity-history-worker-client",
    "activity-history-worker",
  ]);
  cleanup.push(compiled.remove);
  const { ActivityHistoryWorker, createActivityHistoryWorker } = compiled.module;
  const root = mkdtempSync(join(tmpdir(), "codeshell-history-worker-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const sessions = new SessionManager(root);
  sessions.create("/workspace", "gpt-4o", "openai", "owned");
  const ledger = new UsageLedger({ sessionsRoot: root });
  const owner = ledger.owner("owned", "run", [], "main", root);
  const reference = ledger.sessionState("owned", root);
  sessions.updateSessionState("owned", { costState: reference });
  const receipt = ledger.begin(owner, { provider: "openai", model: "gpt-4o" });
  ledger.settle(receipt, { promptTokens: 100, completionTokens: 20, totalTokens: 120 });
  ledger.finish(receipt, "completed");
  for (let index = 0; index < 1500; index++) {
    const requestId = createHash("sha256").update(`fixture-${index}`).digest("hex");
    writeFileSync(
      join(root, "owned", "usage", `${requestId}.json`),
      JSON.stringify({ ...receipt, requestId }),
    );
  }
  const traces = new ModelTraceStore({ storageDir: join(root, ".model-traces") });
  traces.write({
    version: 1,
    id: "request",
    traceId: "run",
    sessionId: "owned",
    source: "fixture",
    purpose: "main",
    provider: "openai",
    model: "gpt-4o",
    startedAt: Date.now(),
    status: "completed",
    stream: false,
    inputState: "not-recorded",
    outputState: "not-recorded",
    attempts: [],
  });
  await traces.flushMaintenance();
  const before = readFileSync(join(root, "owned", "state.json"), "utf8");
  const roomsDir = join(root, "rooms");
  const manager = new RoomManager({
    rootDir: roomsDir,
    createAgent() {
      throw Error("History reads must never start a CLI");
    },
    onMessage() {},
  });
  const room = manager.createRoom({ cwd: root });
  const history = new ActivityHistoryWorker({ sessionsDir: root, roomsDir }, (options) => {
    const worker = createActivityHistoryWorker(options);
    workers.push(worker);
    worker.once("exit", () => workers.splice(workers.indexOf(worker), 1));
    return worker;
  });
  try {
    await history.getConfig(); // Start the actual worker before measuring the scan.
    const roomInput = { rootIdentity: manager.rootIdentity, roomId: room.id };
    const page = await history.roomHistory("rooms/historyPage", {
      ...roomInput,
      request: { limit: 1 },
    });
    assert.equal(page.messages[0].type, "room_created");
    assert.deepEqual(
      await history.roomHistory("rooms/messages", { ...roomInput, sinceSeq: 0 }),
      page.messages,
    );
    await assert.rejects(
      history.roomHistory("rooms/messages", {
        ...roomInput,
        rootIdentity: "different-room-root",
        sinceSeq: 0,
      }),
      /root changed/,
    );
    // One Focus organize read: a session's new messages come back as a day segment.
    // Both messages must land on one local day, so stay clear of midnight.
    const clock = Date.now();
    const midnight = new Date(clock).setHours(0, 0, 0, 0);
    const now = clock - midnight < 5000 ? midnight + 5000 : clock;
    const message = (role, content, timestamp) =>
      JSON.stringify({ type: "message", timestamp, turnNumber: 1, data: { role, content } });
    appendFileSync(
      join(root, "owned", "transcript.jsonl"),
      `${message("user", "帮我看一下审批记录", now - 2000)}\n${message("assistant", "看完了", now - 1000)}\n`,
    );
    const request = { now, since: now - 60_000, seen: {}, ignored: [], limit: 60 };
    const native = [{ id: "owned", title: "审批记录看不到", cwd: "/workspace" }];
    // The projection's project list reaches the same reader the organize read uses.
    await history.mimiExternalActivity({ projectCwds: [] });
    // An unexpected exit must not strand the Host until the next app restart.
    const firstWorker = workers.at(-1);
    await firstWorker.terminate();
    await history.getConfig();
    assert.notEqual(workers.at(-1), firstWorker);
    const revoked = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(revoked, 0, -1);
    await assert.rejects(history.focusDigests({ request, native }, revoked), /revoked/);
    const digests = await history.focusDigests({ request, native });
    assert.deepEqual(digests.sources, { claude: { enabled: false }, codex: { enabled: false } });
    // A read that fails comes back as an error, not as an empty read.
    await assert.rejects(history.focusDigests({ request, native: undefined }), Error);
    assert.deepEqual(
      digests.segments.map((segment) => [segment.session, segment.prompts, segment.reply]),
      [["codeshell:owned", ["帮我看一下审批记录"], "看完了"]],
    );
    assert.deepEqual(
      (
        await history.focusDigests({
          request: { ...request, seen: { "codeshell:owned": now } },
          native,
        })
      ).segments,
      [],
    );
    let heartbeats = 0;
    const timer = setInterval(() => heartbeats++, 1);
    try {
      const summary = await history.usage({ scope: "session", sessionId: "owned" });
      assert.equal(summary.requests, 1501);
      assert.equal(summary.totalTokens, 1501 * 120);
      assert.equal(summary.partial, false);
      assert.ok(heartbeats > 0, "the caller's event loop kept running during the scan");
    } finally {
      clearInterval(timer);
    }
    assert.deepEqual(
      (await history.list()).items.map((record) => record.id),
      ["request"],
    );
    assert.equal((await history.sessions()).items[0]?.sessionId, "owned");
    assert.equal((await history.get("request"))?.record.traceId, "run");
    await assert.rejects(history.list({ storageDir: "/foreign" }), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Unknown model trace query field/);
      return true;
    });
    await assert.rejects(history.get("../foreign"), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Invalid model trace id/);
      return true;
    });
    await assert.rejects(history.usage({ scope: "session", sessionId: "../owned" }), Error);
    const writing = history.setConfig({ captureContent: false, retentionDays: 9 });
    const reading = history.getConfig();
    assert.deepEqual(await writing, await reading);
    assert.deepEqual(
      {
        captureContent: traces.getConfig().captureContent,
        retentionDays: traces.getConfig().retentionDays,
      },
      { captureContent: false, retentionDays: 9 },
    );
    assert.equal(readFileSync(join(root, "owned", "state.json"), "utf8"), before);
  } finally {
    await history.close();
  }
});

test("the real history worker reads three synthetic sources, revokes and reopens the same project", async () => {
  const compiled = await compileMainModules([
    "activity-history-worker-client",
    "activity-history-worker",
  ]);
  cleanup.push(compiled.remove);
  const { ActivityHistoryWorker } = compiled.module;
  const root = mkdtempSync(join(tmpdir(), "mimi-directory-worker-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const settings = join(project, ".code-shell", "settings.json");
  function save(file, records) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  }
  const id = "same-id";
  const native = join(root, "native");
  const nativeTranscript = join(native, id, "transcript.jsonl");
  save(join(native, id, "state.json"), [{ cwd: project, title: "Native" }]);
  save(nativeTranscript, [{ type: "message", data: { role: "user", content: "原生历史" } }]);
  const codexHome = join(root, "codex");
  const claudeHome = join(root, "claude");
  const cc = join(claudeHome, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`);
  const cx = join(codexHome, "sessions", "rollout-fixture.jsonl");
  const missing = join(codexHome, "sessions", "rollout-unreadable.jsonl");
  const marker = "长尾中文 🧪";
  save(cc, [
    {
      type: "user",
      cwd: project,
      sessionId: id,
      entrypoint: "cli",
      message: { content: "可验证首问" },
    },
    {
      type: "assistant",
      cwd: project,
      sessionId: id,
      message: { content: [{ type: "text", text: "CC 回答" }] },
    },
  ]);
  save(cx, [
    { type: "session_meta", payload: { id, cwd: project, originator: "vscode" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Codex 首问" }],
      },
    },
    { type: "event_msg", payload: { type: "padding", text: "x".repeat(600_000) } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "🧪".repeat(265) + marker + "尾".repeat(2_000) }],
      },
    },
  ]);
  save(missing, [
    { type: "session_meta", payload: { id: "empty", cwd: project, originator: "vscode" } },
  ]);
  const files = [nativeTranscript, cc, cx, missing];
  const hashes = () =>
    files.map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));
  const before = hashes();
  const configure = (claude, codex) =>
    save(settings, [
      {
        capabilityOverrides: {
          pet: {
            "externalSessions.visible.claude-code": claude,
            "externalSessions.visible.codex": codex,
          },
        },
      },
    ]);
  const start = () =>
    new ActivityHistoryWorker({
      sessionsDir: native,
      mimiHistoryHomes: { claudeHome, codexHome },
    });
  const calls = { list: 0, search: 0, describe: 0 };
  const command = (history, query, nativeIds = [id]) => {
    calls[query.action]++;
    return history.mimiSessionsDirectory({ query, nativeIds });
  };
  const first = start();
  try {
    configure("off", "on");
    const cold = await command(first, { action: "list" });
    assert.deepEqual(
      cold.sessions.map(({ source }) => source),
      ["codeshell"],
    );
    await first.mimiExternalActivity({ projectCwds: [project] });
    const workbench = await first.mimiRecentSessions({ sinceDays: 1 });
    assert.deepEqual(workbench.sessions.map(({ sessionId }) => sessionId).sort(), ["empty", id]);
    configure("on", "on");
    const list = await command(first, { action: "list" });
    assert.deepEqual(
      list.sessions.map(({ source, sessionId }) => `${source}:${sessionId}`).sort(),
      [`claude:${id}`, `codeshell:${id}`, "codex:empty", `codex:${id}`],
    );
    const search = await command(first, { action: "search", query: marker });
    assert.equal(search.truncated, true);
    assert.equal(search.matches.length, 1);
    assert.match(search.matches[0].snippets[0].text, /长尾中文 🧪/u);
    const described = await command(first, { action: "describe", session_id: `codex:${id}` });
    assert.equal(described.session.initialRequest.text, "Codex 首问");
    assert.equal(described.session.latestResult.truncated, true);
    assert.match(described.session.latestResult.text, /长尾中文 🧪/u);
    assert.equal(
      (await command(first, { action: "describe", session_id: "codex:empty" })).session
        .availability,
      "unreadable",
    );
    assert.equal(
      (await command(first, { action: "describe", session_id: `cs:${id}` }, [])).session,
      null,
    );
    configure("off", "off");
    assert.equal(
      (await command(first, { action: "describe", session_id: `cc:${id}` })).session,
      null,
    );
    assert.equal(
      (await command(first, { action: "describe", session_id: `codex:${id}` })).session,
      null,
    );
    assert.deepEqual(hashes(), before);
    console.log(
      "MIMI_DIRECTORY_EVIDENCE " +
        JSON.stringify({
          cold: cold.sessions.length,
          workbench: workbench.sessions.length,
          list: list.sessions.length,
          search: search.matches.length,
          queryCallsBeforeRestart: { ...calls },
          originalHistorySha256: before,
        }),
    );
  } finally {
    await first.close();
  }
  const rebuilt = start();
  try {
    configure("on", "on");
    await rebuilt.mimiExternalActivity({ projectCwds: [project] });
    assert.equal(
      (await command(rebuilt, { action: "describe", session_id: `cc:${id}` })).session.latestResult
        .text,
      "CC 回答",
    );
    rmSync(cx);
    assert.equal(
      (await command(rebuilt, { action: "describe", session_id: `codex:${id}` })).session,
      null,
    );
  } finally {
    await rebuilt.close();
  }
});

test("registered Sessions and the workbench agree at the native state byte limit", async () => {
  const compiled = await compileMainModules([
    "activity-history-worker-client",
    "activity-history-worker",
  ]);
  cleanup.push(compiled.remove);
  const { ActivityHistoryWorker } = compiled.module;
  const root = mkdtempSync(join(tmpdir(), "mimi-state-limit-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const fixtures = [
    ["one-less", 1024 * 1024 - 1, true],
    ["one-exact", 1024 * 1024, true],
    ["one-more", 1024 * 1024 + 1, true],
    ["astra", 1_080_309, true],
    ["two-less", 2 * 1024 * 1024 - 1, true],
    ["two-exact", 2 * 1024 * 1024, true],
    ["two-more", 2 * 1024 * 1024 + 1, false],
    ["invalid", 1_080_309, false],
  ];
  const rawFiles = [];
  for (const [id, bytes] of fixtures) {
    const dir = join(root, id);
    mkdirSync(dir);
    const prefix = JSON.stringify({
      cwd: root,
      title: id,
      origin: "desktop",
      parentSessionId: null,
      status: "completed",
      summary: "长摘要🧪",
    }).slice(0, -2);
    // Include multi-byte text with a large summary and match bytes, not JS length.
    const suffix = id === "invalid" ? '"]' : '"}';
    const state = prefix + "x".repeat(bytes - Buffer.byteLength(prefix + suffix)) + suffix;
    assert.equal(Buffer.byteLength(state), bytes);
    const stateFile = join(dir, "state.json");
    const transcript = join(dir, "transcript.jsonl");
    writeFileSync(stateFile, state);
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "message",
        data: { role: "assistant", content: "状态复核🧪" },
      }) + "\n",
    );
    rawFiles.push(stateFile, transcript);
  }
  const digest = () =>
    rawFiles.map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));
  const before = digest();
  const expected = fixtures
    .filter(([, , visible]) => visible)
    .map(([id]) => id)
    .sort();
  const history = new ActivityHistoryWorker({ sessionsDir: root });
  const tool = PET_MANAGER_TOOL_CATALOG.find(({ definition }) => definition.name === "Sessions");
  try {
    const list = async () =>
      (await listDiskSessions({ limit: 50 }, root)).sessions.map(
        ({ engineSessionId }) => engineSessionId,
      );
    assert.deepEqual((await list()).sort(), expected);
    for (const host of [false, true]) {
      const services = host
        ? {
            petSessionsDirectory: async (query) =>
              history.mimiSessionsDirectory({ query, nativeIds: await list() }),
          }
        : { petSessionsRootDir: root };
      const invoke = (query) =>
        tool.execute(query, { sessionId: "pet-state-limit", runScopedServices: services });
      const listed = JSON.parse(await invoke({ action: "list" })).sessions;
      const found = JSON.parse(await invoke({ action: "search", query: "状态复核🧪" })).matches;
      assert.deepEqual(listed.map(({ sessionId }) => sessionId).sort(), expected);
      assert.deepEqual(found.map(({ sessionId }) => sessionId).sort(), expected);
      for (const { id } of [...listed, ...found]) {
        const detail = JSON.parse(await invoke({ action: "describe", session_id: id }));
        assert.equal(detail.id, id);
        assert.equal(detail.latestResult.text, "状态复核🧪");
      }
      for (const [id, , visible] of fixtures) {
        if (!visible)
          assert.match(
            await invoke({ action: "describe", session_id: `cs:${id}` }),
            /not an available ordinary Work Session/u,
          );
      }
    }
    assert.deepEqual(digest(), before);
    console.log(
      "MIMI_NATIVE_STATE_BOUNDARIES " +
        JSON.stringify({ fixtures, expected, untouchedFiles: rawFiles.length }),
    );
  } finally {
    await history.close();
  }
});
