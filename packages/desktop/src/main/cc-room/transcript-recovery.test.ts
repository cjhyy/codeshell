import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RoomManager } from "@cjhyy/code-shell-host/external-rooms";
import { TranscriptSubscriptionManager } from "./transcript-subscriptions.js";

const roots: string[] = [];
const managers: TranscriptSubscriptionManager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.closeAll();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const line = (text: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "transcript-recovery-"));
  roots.push(root);
  const file = join(root, "transcript.jsonl");
  writeFileSync(file, line("initial"));
  const checkpoints = join(root, "checkpoints");
  const rooms = join(root, "rooms");
  const room = new RoomManager({
    rootDir: rooms,
    createAgent: () => {
      throw new Error("unused");
    },
    onMessage() {},
  }).createRoom({ cwd: "/fixture", kind: "claude-code", claudeSessionId: "external-id" });
  const target = {
    roomId: room.id,
    cwd: "/fixture",
    sessionId: "external-id",
    kind: "claude-code" as const,
    subscriberId: "desktop",
    limit: 50,
  };
  const failures: string[] = [];
  function open(failAfterFirst = false) {
    const roomManager = new RoomManager({
      rootDir: rooms,
      createAgent: () => {
        throw new Error("unused");
      },
      onMessage() {},
    });
    const manager = new TranscriptSubscriptionManager({
      checkpointDir: checkpoints,
      hasTranscriptHistory: (id) => roomManager.hasTranscriptHistory(id),
      resolveFile: () => file,
      onStart: (id) => roomManager.beginTranscriptFollow(id),
      onStop: (id) => roomManager.endTranscriptFollow(id),
      roomCursor: (id) => roomManager.latestSeq(id),
      roomActivity: ({ roomId, sessionId }, through) =>
        roomManager.getTranscriptActivity(roomId, sessionId, through),
      onMessages: (id, messages) => {
        if (failAfterFirst) {
          roomManager.ingestTranscriptMessages(id, messages.slice(0, 1));
          throw new Error("synthetic crash after first Room fsync");
        }
        roomManager.ingestTranscriptMessages(id, messages);
      },
      onFailure: (_id, message) => failures.push(message),
      pollIntervalMs: 60_000,
    });
    managers.push(manager);
    return { manager, roomManager };
  }
  const checkpoint = () =>
    JSON.parse(
      readFileSync(
        join(checkpoints, readdirSync(checkpoints).find((name) => name.endsWith(".json"))!),
        "utf8",
      ),
    );
  return { root, file, checkpoints, target, failures, open, checkpoint };
}
test("cold Claude subscription restores Host status between replies without duplicating mirrored rows", () => {
  const f = fixture();
  const { roomId } = f.target;
  const timed = (text: string, ts: number) =>
    JSON.stringify({ ...JSON.parse(line(text)), timestamp: new Date(ts).toISOString() }) + "\n";
  writeFileSync(f.file, timed("reply", 10) + timed("continued", 30));
  const first = f.open();
  first.manager.subscribe(f.target);
  first.manager.closeAll();
  const status = { seq: 3, ts: 20, from: "system", type: "status", text: "waiting" };
  const failure = { ...status, seq: 5, ts: 40, type: "error" };
  const file = join(f.root, "rooms", roomId, "messages.jsonl");
  const rows = [
    { seq: 2, ts: 10, from: "agent", type: "text", text: "reply" },
    { ...status, clientDeviceId: "private" },
    { ...status, seq: 4, transcriptSource: "mirror" },
    failure,
  ];
  appendFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const original = readFileSync(file);
  for (const subscriberId of ["desktop", "mobile"]) {
    const { manager, roomManager } = f.open();
    const snapshot = manager.subscribe({ ...f.target, subscriberId });
    expect(snapshot.roomCursor).toBe(5);
    expect(snapshot.roomActivity).toEqual([status, failure]);
    expect(snapshot.messages.map(({ text, ts }) => [text, ts])).toEqual([
      ["reply", 10],
      ["continued", 30],
    ]);
    expect(roomManager.getTranscriptActivity(roomId, f.target.sessionId, 3)).toEqual([status]);
    expect(() => roomManager.getTranscriptActivity(roomId, "wrong", 3)).toThrow(/identity/);
    manager.closeAll();
  }
  expect(readFileSync(file)).toEqual(original);
});

test("cold Host uses durable newline checkpoint and persists output missed while closed", () => {
  const f = fixture();
  const first = f.open();
  first.manager.subscribe(f.target);
  first.manager.closeAll();
  const fragment = line("missed 😀 output");
  appendFileSync(f.file, fragment.slice(0, 22));
  const second = f.open();
  second.manager.subscribe(f.target);
  expect(
    second.roomManager.getHistoryPage(f.target.roomId).messages.filter((m) => m.from === "agent"),
  ).toHaveLength(0);
  appendFileSync(f.file, fragment.slice(22));
  second.manager.subscribe({ ...f.target, subscriberId: "mobile" });
  expect(
    second.roomManager
      .getHistoryPage(f.target.roomId)
      .messages.filter((m) => m.from === "agent")
      .map((m) => m.text),
  ).toEqual(["missed 😀 output"]);
  expect(f.checkpoint().offset).toBe(Buffer.byteLength(readFileSync(f.file)));
  second.manager.closeAll();
  const third = f.open();
  third.manager.subscribe(f.target);
  expect(
    third.roomManager.getHistoryPage(f.target.roomId).messages.filter((m) => m.from === "agent"),
  ).toHaveLength(1);
});
test("crash between Room append and checkpoint commit retries actual source keys without duplicates", () => {
  const f = fixture();
  const first = f.open(true);
  first.manager.subscribe(f.target);
  appendFileSync(f.file, line("first") + line("second"));
  expect(() => first.manager.subscribe({ ...f.target, subscriberId: "mobile" })).toThrow(
    "synthetic crash",
  );
  expect(f.checkpoint().status).toBe("pending");
  const second = f.open();
  second.manager.subscribe(f.target);
  const messages = second.roomManager
    .getHistoryPage(f.target.roomId)
    .messages.filter((m) => m.from === "agent");
  expect(messages.map((m) => m.text)).toEqual(["first", "second"]);
  expect(new Set(messages.map((m) => m.transcriptSource)).size).toBe(2);
  expect(f.checkpoint().status).toBe("committed");
});
for (const mode of [
  "shrink",
  "same-size rewrite",
  "longer rewrite",
  "rotation",
  "malformed",
  "oversize partial",
] as const)
  test(`${mode} latches a visible durable barrier across Host restart`, () => {
    const f = fixture();
    const first = f.open();
    first.manager.subscribe(f.target);
    if (mode === "shrink") truncateSync(f.file, 0);
    if (mode === "same-size rewrite") writeFileSync(f.file, line("changed"));
    if (mode === "longer rewrite")
      writeFileSync(f.file, line("replacement longer") + line("suffix"));
    if (mode === "rotation") {
      renameSync(f.file, `${f.file}.old`);
      writeFileSync(f.file, line("replacement"));
    }
    if (mode === "malformed") appendFileSync(f.file, "{broken}\n");
    if (mode === "oversize partial") appendFileSync(f.file, "x".repeat(4 * 1024 * 1024 + 1));
    expect(() => first.manager.subscribe({ ...f.target, subscriberId: "mobile" })).toThrow();
    expect(f.failures).toHaveLength(1);
    expect(f.checkpoint().status).toBe("failed");
    // Even restoring the exact old inode/prefix cannot silently revive this lease.
    if (mode === "rotation") {
      rmSync(f.file);
      renameSync(`${f.file}.old`, f.file);
    } else writeFileSync(f.file, line("initial"));
    expect(() => first.manager.subscribe(f.target)).toThrow();
    expect(() => f.open().manager.subscribe(f.target)).toThrow();
    expect(f.failures).toHaveLength(1);
  });
test("a room cannot reuse a follower or saved checkpoint for another native identity", () => {
  const f = fixture();
  const first = f.open();
  first.manager.subscribe(f.target);
  expect(() => first.manager.subscribe({ ...f.target, sessionId: "other" })).toThrow("identity");
  first.manager.closeAll();
  expect(() => f.open().manager.subscribe({ ...f.target, kind: "codex" })).toThrow("identity");
});
test("corrupt checkpoint fails instead of taking a fresh EOF baseline", () => {
  const f = fixture();
  const first = f.open();
  first.manager.subscribe(f.target);
  first.manager.closeAll();
  writeFileSync(
    join(f.checkpoints, readdirSync(f.checkpoints).find((name) => name.endsWith(".json"))!),
    "{broken",
  );
  appendFileSync(f.file, line("missed"));
  expect(() => f.open().manager.subscribe(f.target)).toThrow();
});

test("missing checkpoint with persisted transcript provenance cannot silently rebaseline EOF", () => {
  const f = fixture();
  const first = f.open();
  first.manager.subscribe(f.target);
  appendFileSync(f.file, line("persisted"));
  first.manager.subscribe({ ...f.target, subscriberId: "mobile" });
  first.manager.closeAll();
  rmSync(join(f.checkpoints, readdirSync(f.checkpoints).find((name) => name.endsWith(".json"))!));
  appendFileSync(f.file, line("missed"));
  expect(() => f.open().manager.subscribe(f.target)).toThrow("checkpoint is missing");
});

test("independent Node writer can keep appending during long-file capture, paging and cold recovery", async () => {
  const { spawn } = await import("node:child_process");
  const f = fixture();
  // 62 MiB of valid non-rendered CLI metadata exercises consumed-prefix checks
  // without making a synthetic giant assistant bubble dominate the UI test.
  const metadata = JSON.stringify({ type: "progress", detail: "m".repeat(128 * 1024) }) + "\n";
  writeFileSync(f.file, metadata.repeat(496));
  const writerSource = `
    import { appendFileSync, closeSync, openSync } from 'node:fs';
    const file = process.argv[1];
    const fd = openSync(file, 'a');
    try {
      console.log('ready');
      for (let n = 0; n < 120; n++) {
        const metadata = JSON.stringify({type:'progress', detail:'x'.repeat(128)})+'\\n';
        const message = JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'writer-'+n}]}})+'\\n';
        const bytes = Buffer.from(metadata + message);
        appendFileSync(fd, bytes.subarray(0, 100));
        await new Promise(resolve => setTimeout(resolve, 2));
        appendFileSync(fd, bytes.subarray(100));
        await new Promise(resolve => setTimeout(resolve, 50));
        if ((n + 1) % 20 === 0) console.log('progress:' + (n + 1));
      }
    } finally {
      closeSync(fd);
    }
    console.log('done:120');
  `;
  const child = spawn("node", ["--input-type=module", "-e", writerSource, f.file], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Keep consuming both pipes and bound diagnostics without assuming a pipe
  // caused an exit/close timeout. The writer emits only six progress records.
  let stdout = "",
    stderr = "",
    stdoutBytes = 0,
    completed = 0,
    lastProgressAt: number | undefined,
    loopDone = false;
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    stdout = (stdout + chunk.toString()).slice(-2000);
    const progress = [...stdout.matchAll(/progress:(\d+)\n/g)].at(-1);
    if (progress && Number(progress[1]) > completed) {
      completed = Number(progress[1]);
      lastProgressAt = Date.now();
    }
    loopDone ||= stdout.includes("done:120\n");
  });
  child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
  let exitedYet = false;
  let exitEvent: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let closeEvent: typeof exitEvent;
  child.once("exit", (code, signal) => {
    exitedYet = true;
    exitEvent = { code, signal };
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      closeEvent = { code, signal };
      resolve(code);
    });
  });
  // Report the writer's state instead of an opaque test timeout if it never closes.
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const settled = () =>
    Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        closeTimer = setTimeout(() => {
          let processPresence: string;
          try {
            process.kill(child.pid!, 0);
            processPresence = "present";
          } catch (error) {
            processPresence = (error as NodeJS.ErrnoException).code ?? String(error);
          }
          reject(
            new Error(
              `writer did not close: ${JSON.stringify({
                pid: child.pid,
                exitCode: child.exitCode,
                signalCode: child.signalCode,
                exitedYet,
                exitEvent: exitEvent ?? null,
                closeEvent: closeEvent ?? null,
                processPresence,
                completed,
                loopDone,
                progressAgeMs: lastProgressAt === undefined ? null : Date.now() - lastProgressAt,
                stdoutBytes,
                stdout,
                stdoutEnded: child.stdout.readableEnded,
                stderrEnded: child.stderr.readableEnded,
                stderr: stderr.slice(-2000),
              })}`,
            ),
          );
        }, 30_000);
      }),
    ]).finally(() => clearTimeout(closeTimer));
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once("data", () => resolve());
      child.once("error", reject);
    });
    const first = f.open();
    const started = performance.now();
    first.manager.subscribe(f.target);
    const initialMs = performance.now() - started;
    const drains: number[] = [];
    for (let n = 0; n < 6; n++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const start = performance.now();
      first.manager.subscribe({ ...f.target, subscriberId: "mobile" });
      drains.push(performance.now() - start);
    }
    console.log("CCRoom ongoing writer capture", JSON.stringify({ initialMs, drains }));
    expect(child.exitCode).toBeNull();
    first.manager.subscribe(f.target);
    expect(f.failures).toEqual([]);
    expect(f.checkpoint().status).toBe("committed");
    const history = first.roomManager.getHistoryPage(f.target.roomId, { limit: 7 });
    let page = history;
    let count = page.messages.length;
    while (page.nextCursor) {
      page = first.roomManager.getHistoryPage(f.target.roomId, {
        cursor: page.nextCursor,
        limit: 7,
      });
      count += page.messages.length;
    }
    expect(count).toBe(history.throughSeq);
    expect(child.exitCode).toBeNull();
    first.manager.closeAll();
    const cold = f.open();
    const coldStart = performance.now();
    cold.manager.subscribe(f.target);
    const coldMs = performance.now() - coldStart;
    console.log("CCRoom ongoing writer cold", JSON.stringify({ coldMs }));
    expect(await settled()).toBe(0);
    expect(completed).toBe(120);
    expect(loopDone).toBe(true);
    const snapshot = cold.manager.subscribe(f.target);
    expect(snapshot.messages.map((message) => message.text)).toEqual(
      Array.from({ length: 50 }, (_, n) => `writer-${n + 70}`),
    );
    appendFileSync(f.file, line("offline-after-writer"));
    cold.manager.subscribe({ ...f.target, subscriberId: "mobile" });
    expect(
      cold.roomManager
        .getHistoryPage(f.target.roomId)
        .messages.filter((message) => message.text === "offline-after-writer"),
    ).toHaveLength(1);
    expect(f.failures).toEqual([]);
    // A measured regression bound prevents restoring full JSON parsing on each
    // poll. It allows slower shared CI hosts; the receipt records actual costs.
    expect(Math.max(initialMs, coldMs, ...drains)).toBeLessThan(2000);
    console.log(
      "CCRoom independent writer timing",
      JSON.stringify({
        bytes: readFileSync(f.file).length,
        initialMs: Math.round(initialMs),
        maxDrainMs: Math.round(Math.max(...drains)),
        coldMs: Math.round(coldMs),
      }),
    );
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await closed;
  }
}, 90000);

function turns(kind: "claude-code" | "codex", from: number, count: number): string {
  const json = (value: unknown) => JSON.stringify(value) + "\n";
  let raw = "";
  for (let id = from; id < from + count; id++)
    raw +=
      kind === "codex"
        ? json({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: `u${id}` }],
            },
          }) +
          json({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: `a${id}` }],
            },
          }) +
          json({
            type: "response_item",
            payload: { type: "function_call", call_id: `c${id}`, name: "exec", arguments: "{}" },
          }) +
          json({ type: "metadata", padding: "p".repeat(512) })
        : json({ type: "user", message: { content: `u${id}` } }) +
          json({
            type: "assistant",
            message: {
              content: [
                { type: "text", text: `a${id}` },
                { type: "tool_use", id: `c${id}`, name: "Bash", input: { command: `ls ${id}` } },
              ],
            },
          }) +
          json({
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: `c${id}`, content: "ok" }] },
          }) +
          json({ type: "metadata", padding: "p".repeat(512) });
  return raw;
}
function checkpointPath(f: ReturnType<typeof fixture>) {
  return join(f.checkpoints, readdirSync(f.checkpoints).find((name) => name.endsWith(".json"))!);
}

for (const kind of ["claude-code", "codex"] as const)
  test(`${kind} cold open reads only the tail yet keeps full-parse page indices`, async () => {
    const { parseCodexRecentHistory, parseRecentHistory } =
      await import("@cjhyy/code-shell-capability-coding/orchestration");
    const parse = kind === "codex" ? parseCodexRecentHistory : parseRecentHistory;
    const f = fixture();
    const target = { ...f.target, kind, limit: 150 };
    let raw = turns(kind, 0, 400);
    writeFileSync(f.file, raw);
    const first = f.open();
    const initial = first.manager.subscribe(target);
    expect(initial).toMatchObject(parse(raw, 150));
    first.manager.closeAll();
    // The first open persisted the message count at its newline checkpoint.
    expect(f.checkpoint().historyCount).toBe(parse(raw, 1).totalCount);
    const appended = turns(kind, 400, 3);
    appendFileSync(f.file, appended);
    raw += appended;
    const cold = f.open();
    const snapshot = cold.manager.subscribe(target);
    const expected = parse(raw, 150);
    expect({
      messages: snapshot.messages,
      totalCount: snapshot.totalCount,
      hasMore: snapshot.hasMore,
      startIndex: snapshot.startIndex,
    }).toEqual(expected);
    // Output appended while closed reached the Room exactly once.
    expect(
      cold.roomManager
        .getHistoryPage(target.roomId)
        .messages.filter((m) => m.type === "text" && m.from === "user")
        .map((m) => m.text),
    ).toEqual(["u400", "u401", "u402"]);
    cold.manager.closeAll();
    // Proof that the head was not parsed: a deliberately shifted stored count
    // is carried as-is (the window alone cannot know the absolute index).
    const saved = f.checkpoint();
    writeFileSync(
      checkpointPath(f),
      JSON.stringify({ ...saved, historyCount: saved.historyCount + 7 }),
    );
    const shifted = f.open().manager.subscribe(target);
    expect(shifted.totalCount).toBe(expected.totalCount + 7);
    expect(shifted.messages).toEqual(expected.messages);
    expect(f.failures).toEqual([]);
  });

test("an impossible stored count falls back to one full parse", () => {
  const f = fixture();
  const raw = turns("claude-code", 0, 50);
  writeFileSync(f.file, raw);
  f.open().manager.subscribe(f.target);
  managers.splice(0).forEach((manager) => manager.closeAll());
  writeFileSync(checkpointPath(f), JSON.stringify({ ...f.checkpoint(), historyCount: 3 }));
  const snapshot = f.open().manager.subscribe(f.target);
  expect(snapshot.totalCount).toBe(100);
  expect(snapshot.startIndex).toBe(50);
});

test("legacy checkpoints without a count are upgraded on the next open", () => {
  const f = fixture();
  writeFileSync(f.file, turns("claude-code", 0, 20));
  f.open().manager.subscribe(f.target);
  managers.splice(0).forEach((manager) => manager.closeAll());
  const { historyCount: _dropped, ...legacy } = f.checkpoint();
  writeFileSync(checkpointPath(f), JSON.stringify(legacy));
  expect(f.open().manager.subscribe(f.target).totalCount).toBe(40);
  expect(f.checkpoint().historyCount).toBe(40);
});

test("reopening in the same Host reuses the stopped follower and reads only new bytes", () => {
  const f = fixture();
  writeFileSync(f.file, turns("claude-code", 0, 30));
  const host = f.open();
  const first = host.manager.subscribe(f.target);
  host.manager.unsubscribe(f.target.subscriberId, f.target.roomId);
  appendFileSync(f.file, line("while closed"));
  const reopened = host.manager.subscribe(f.target);
  expect(reopened.totalCount).toBe(first.totalCount + 1);
  expect(reopened.messages.at(-1)?.text).toBe("while closed");
  expect(
    host.roomManager
      .getHistoryPage(f.target.roomId)
      .messages.filter((m) => m.text === "while closed"),
  ).toHaveLength(1);
  expect(f.checkpoint().offset).toBe(Buffer.byteLength(readFileSync(f.file)));
  host.manager.unsubscribe(f.target.subscriberId, f.target.roomId);
  // A rewrite of the consumed head while nobody followed still latches.
  const bytes = readFileSync(f.file);
  bytes.write("U", bytes.indexOf('"u0"') + 1);
  writeFileSync(f.file, bytes);
  expect(() => host.manager.subscribe(f.target)).toThrow("prefix was rewritten");
  expect(f.failures).toHaveLength(1);
  expect(f.checkpoint().status).toBe("failed");
});

test("live reads reject a rewrite just before the committed offset", () => {
  const f = fixture();
  writeFileSync(f.file, line("x".repeat(200 * 1024)) + line("before offset"));
  const host = f.open();
  host.manager.subscribe(f.target);
  const bytes = readFileSync(f.file);
  bytes.write("B", bytes.lastIndexOf("before offset"));
  writeFileSync(f.file, Buffer.concat([bytes, Buffer.from(line("after"))]));
  expect(() => host.manager.subscribe({ ...f.target, subscriberId: "mobile" })).toThrow(
    "prefix was rewritten",
  );
  expect(
    host.roomManager.getHistoryPage(f.target.roomId).messages.filter((m) => m.text === "after"),
  ).toHaveLength(0);
});

test("cold Codex subscription pairs local occupancy by sequence without replaying the room mirror", () => {
  const root = mkdtempSync(join(tmpdir(), "transcript-occupied-"));
  roots.push(root);
  const file = join(root, "rollout.jsonl");
  const transcriptLine = (text: string) =>
    JSON.stringify({
      timestamp: "2026-12-13T12:00:00Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    }) + "\n";
  writeFileSync(file, transcriptLine("original"));
  const storage = join(root, "rooms");
  const createRoomManager = () =>
    new RoomManager({
      rootDir: storage,
      createAgent: () => {
        throw Error("unused");
      },
      onMessage() {},
    });
  const room = createRoomManager().createRoom({
    cwd: root,
    kind: "codex",
    claudeSessionId: "original-thread",
  });
  const target = {
    roomId: room.id,
    sessionId: "original-thread",
    cwd: root,
    kind: "codex" as const,
    subscriberId: "desktop",
    limit: 50,
  };
  const attach = (name: string, path: string) => ({ name, path, size: 73, mime: "image/png" });
  const attachment = attach("photo.png", `.code-shell/attachments/${room.id}/photo.png`);
  const open = () => {
    const roomManager = createRoomManager();
    const manager = new TranscriptSubscriptionManager({
      checkpointDir: join(root, "checkpoints"),
      roomCursor: (id) => roomManager.latestSeq(id),
      roomActivity: ({ roomId, sessionId }, through) =>
        roomManager.getTranscriptActivity(roomId, sessionId, through),
      resolveFile: () => file,
      onStart: (id) => roomManager.beginTranscriptFollow(id),
      onStop: (id) => roomManager.endTranscriptFollow(id),
      onMessages: (id, messages) => roomManager.ingestTranscriptMessages(id, messages),
    });
    managers.push(manager);
    return manager;
  };
  const first = open();
  expect(first.subscribe(target).roomActivity).toBeUndefined();
  first.closeAll();
  const rows = [
    { seq: 2, ts: 20, from: "user", type: "text", text: "original" },
    {
      seq: 3,
      ts: 30,
      from: "user",
      type: "text",
      text: "held",
      clientDeviceId: "private",
      attachments: [
        attachment,
        attach("private.png", "/private/original.png"),
        attach("other.png", ".code-shell/attachments/room_x_y/other.png"),
      ],
    },
    {
      seq: 4,
      ts: 40,
      from: "system",
      type: "error",
      text: "occupied",
      reason: "thread_occupied",
      summary:
        "Codex thread-store conflict: thread original-thread already has an active writer (exit 1)\n输入 #3 · fixture-id",
    },
  ];
  appendFileSync(
    join(storage, room.id, "messages.jsonl"),
    rows.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  appendFileSync(file, transcriptLine("after"));
  const cold = open();
  const snapshot = cold.subscribe(target);
  expect(snapshot.messages.map(({ text }) => text)).toEqual(["original", "after"]);
  expect(snapshot.roomActivity).toEqual([
    { seq: 3, ts: 30, from: "user", type: "text", text: "held", attachments: [attachment] },
    {
      seq: 4,
      ts: 40,
      from: "system",
      type: "error",
      text: "occupied",
      reason: "thread_occupied",
      summary: rows[2]!.summary,
    },
  ]);
  expect(snapshot.roomCursor).toBe(5);
  expect(cold.subscribe(target).roomActivity).toEqual(snapshot.roomActivity);
  expect(() => cold.subscribe({ ...target, sessionId: "other-thread" })).toThrow(/identity/);
});
