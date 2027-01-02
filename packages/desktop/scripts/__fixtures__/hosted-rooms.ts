import { CodexRoomAgent } from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import { roomProcessTransport } from "@cjhyy/code-shell-host/external-rooms";
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { encodeCwd } from "@cjhyy/code-shell-capability-coding/orchestration";
import { roomProcessLauncher } from "@cjhyy/code-shell-host/external-rooms";
import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import { RoomMetadata } from "@cjhyy/code-shell-host/external-rooms";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { PrivateHostPeer, type PrivatePort } from "../../src/host/native-peer.js";
import { SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import { hostedRooms } from "../../src/host/rooms/service.js";
import { NativeRooms } from "../../src/main/desktop-host/rooms-client.js";
import type { DesktopHostIdentity } from "../../src/shared/desktop-host-protocol.js";
import { roomWorkbenchKey } from "../../src/shared/workbench-rooms.js";

const root = realpathSync.native(process.argv[2]!);
const cwd = join(root, ".code-shell", "no-repo");
const journal = join(root, "activity.jsonl");
const text = (message: string) => appendFileSync(journal, message + "\n");
const observed = () => readFileSync(journal, "utf8").trim().split("\n");
const here = fileURLToPath(import.meta.url);
type WorkbenchAction = Parameters<ReturnType<typeof hostedRooms>["workbench"]>[0];
const workbenchIdentity = (frameGeneration: number): DesktopHostIdentity => ({
  windowKind: "workbench",
  webContentsId: 18,
  frameToken: "fixture",
  frameGeneration,
});
function port(channel: NodeJS.Process | ChildProcess): PrivatePort {
  return {
    send: (value) => channel.send!(value as object),
    listen: (receive, closed) => {
      channel.on("message", receive);
      channel.once("disconnect", closed);
    },
    close: () => {
      if (channel.connected) channel.disconnect();
    },
  };
}
async function until(ok: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (ok()) return;
    await wait(10);
  }
  throw Error("room fixture timeout: " + observed());
}
const cliThread = "dk10-fixture-thread";
const cliMarker = "codeshell-dk10-room-fixture";
const cli = join(root, "dk10-room-cli.mjs");
const cliLedger = join(root, "dk10-process.jsonl");
const nodeBinary = realpathSync.native(process.execPath);
const hashFile = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const cliSource = String.raw`#!${nodeBinary}
import { appendFileSync } from "node:fs";
const [command, ...args] = process.argv.slice(2);
const thread = ${JSON.stringify(cliThread)};
const marker = ${JSON.stringify(cliMarker)};
if (command === "--version") {
  console.log(JSON.stringify({ marker, thread, interpreter: process.execPath }));
  process.exit(0);
}
if (command !== "exec" || (args.includes("resume") && args[args.indexOf("resume") + 1] !== thread))
  process.exit(91);
const write = (record) => appendFileSync(${JSON.stringify(cliLedger)}, JSON.stringify(record) + "\n");
write({ marker, thread, pid: process.pid, args });
console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  write({ marker, thread, input });
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "received " + input } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
});
`;
function verifyCli() {
  const stat = lstatSync(cli);
  assert(!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1);
  assert.equal(realpathSync.native(cli), cli);
  assert.equal(readFileSync(cli, "utf8"), cliSource);
  assert.equal(realpathSync.native(process.execPath), nodeBinary);
  assert.equal(hashFile(nodeBinary), readFileSync(join(root, "dk10-node.sha256"), "utf8"));
  if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o700);
}

if (process.argv[3] === "utility" || process.argv[3] === "cli-utility") {
  const peer = new PrivateHostPeer(
    port(process),
    (method, input, signal) => {
      if (method !== "fixture/workbench") return rooms.run(method, input, signal);
      const { caller, action } = input as { caller: DesktopHostIdentity; action: WorkbenchAction };
      return rooms.workbench(
        action,
        {
          id: caller.webContentsId,
          key: roomWorkbenchKey(caller),
          identity: caller,
          assertCurrent: () => signal.throwIfAborted(),
        },
        signal,
      );
    },
    () => {
      rooms.close();
      process.exit();
    },
    (method, key) => rooms.notice(method, key),
  );
  const rooms: ReturnType<typeof hostedRooms> = hostedRooms(() => peer, root, {
    models: async () => [],
    decisions: new SessionLiveDecisions({ publish: () => true }),
    creation: {
      room: async (room) => {
        new SessionManager(sessionsRoot()).create(
          sessionsRoot(),
          room.cwd,
          "fixture",
          "room-" + room.id,
        );
      },
      failed(error) {
        throw error;
      },
    } as never,
    output: (id, event) => {
      if (event.type === "session_user_message") text("input " + id + " " + event.text);
    },
    read: () => async () => {
      throw Error("Unexpected external read");
    },
    ...(process.argv[3] === "cli-utility"
      ? {
          createAgent(room, emit, confirmThread) {
            const launch = roomProcessLauncher(join(root, "mobile-remote", "room-processes"), [
              "room:" + room.id,
            ]);
            return new CodexRoomAgent({
              cwd: room.cwd,
              permissionMode: room.permissionMode,
              resumeThreadId: room.claudeSessionId,
              command: "codex",
              process: roomProcessTransport((command, args, options) => {
                verifyCli();
                assert.equal(command, "codex");
                assert.equal(args[0], "exec");
                assert.equal(options.cwd, cwd);
                return launch(cli, args, options);
              }),
              onEvent(event) {
                if (event.type === "turn_end") text("finished " + room.id);
                emit(event);
              },
              onThreadId: confirmThread,
            });
          },
        }
      : {
          createAgent: (room, emit, _confirm, session) => {
            let active = false;
            return {
              start() {
                active = true;
                text("start " + room.permissionMode);
              },
              stop() {
                active = false;
              },
              isRunning: () => active,
              send(value) {
                text("send " + value);
                if (value === "needs-review") {
                  const turn = session!.turn({ text: value });
                  text("review-turn " + turn.runId);
                  emit({
                    type: "approval_request",
                    toolName: "Read",
                    requestId: "offline-card",
                    input: { file_path: "private-test-path" },
                  });
                  return active;
                }
                if (value === "crash-during-write") process.kill(process.pid, "SIGKILL");
                if (value !== "keep-busy")
                  setTimeout(() => emit({ type: "turn_end", reason: "complete" }), 15);
                return active;
              },
            };
          },
        }),
  });
} else if (process.argv[3] === "launcher") {
  const launch = roomProcessLauncher(join(root, "guard"), ["room1", "session1"]);
  // Simulate an independent CLI finishing a turn after its launcher dies.
  const proc = launch(
    process.execPath,
    [
      "-e",
      'const fs=require("node:fs");fs.writeFileSync(process.argv[1],"started");setTimeout(()=>{},30000)',
      join(root, "running"),
    ],
    {
      detached: true,
      cwd: root,
      env: process.env,
    },
  );
  process.send!({ pid: proc.pid });
  process.on("message", () => {});
} else {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(journal, "");
  const sessionId = "fixture-thread";
  const dir = join(root, ".claude", "projects", encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, sessionId + ".jsonl"),
    JSON.stringify({
      type: "user",
      cwd,
      sessionId,
      message: { role: "user", content: "fixture origin" },
    }) + "\n",
  );
  const output: MobileServerEvent[] = [];
  let valid = true;
  let dialogShown!: () => void;
  const dialog = new Promise<void>((resolve) => {
    dialogShown = resolve;
  });
  let doc = new AbortController();
  let generation = 1;
  let peer!: PrivateHostPeer;
  const desktop = (action: WorkbenchAction) =>
    peer.call("fixture/workbench", { caller: workbenchIdentity(generation), action }, doc.signal);
  const rooms = new NativeRooms(() => peer, {
    workbenchDocument(identity) {
      if (roomWorkbenchKey(identity) !== roomWorkbenchKey(workbenchIdentity(generation)))
        throw Error("Workbench was revoked");
      return doc.signal;
    },
    listBackground: async () => [],
    projects: async () => {},
    remote: {
      onlineDeviceIds: () => (valid ? ["phone"] : []),
      hasAuthenticatedViewer: (v, d) => valid && v === "view" && d === "phone",
      isTrustedDevice: (d) => valid && d === "phone",
      sendToViewer: (_v, e) => {
        output.push(e);
      },
      sendToDevice: (_d, e) => {
        output.push(e);
      },
      broadcast: (e) => {
        output.push(e);
      },
    },
    uploads: {
      claim() {
        throw Error("No upload in fixture");
      },
      retain() {},
      release: async () => {},
      finalize: async () => {},
      discard: async () => {},
    },
    confirm: async (_request, _origin, signal) => {
      dialogShown();
      await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      return { approved: true };
    },
    publish: (event) => {
      if (event.type !== "room.changed") output.push(event);
    },
  });
  const start = (mode = "utility") => {
    const child = fork(here, [root, mode], {
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    peer = new PrivateHostPeer(
      port(child),
      (m, i, s) => rooms.handle(m, i, s),
      () => rooms.disconnect(),
      (m, i) => rooms.notice(m, i),
    );
    void rooms.connected().catch(() => {});
    return child;
  };
  const phone = (e: object) =>
    rooms.phone({ ...e, deviceId: "phone", viewerId: "view" } as Parameters<
      NativeRooms["phone"]
    >[0]);
  const list = () => desktop({ op: "list" }) as Promise<Array<{ id: string; open: boolean }>>;
  let child = start();
  try {
    const room = (await desktop({
      op: "create",
      input: { cwd, name: "fixture" },
    })) as { id: string };
    await phone({ type: "session-v2/rooms/list" });
    assert.ok(
      output.some((e) => e.type === "session-v2/rooms/list/ok" && e.rooms.some((r) => r.id === room.id)),
    );
    // Desktop is already waiting in a room that this phone has never opened.
    rooms.left("view");
    valid = false;
    await desktop({ op: "send", roomId: room.id, text: "needs-review", inputId: "review" });
    await until(() =>
      output.some((e) => e.type === "session-v2/rooms/cli/approvalRequest" && e.req.requestId === "offline-card"),
    );
    const catalog = async () => {
      const start = output.length;
      await phone({ type: "session-v2/rooms/list", includePendingApprovals: true });
      const event = output
        .slice(start)
        .find(
          (e) =>
            e.type === "session-v2/rooms/list/ok" && e.rooms.some((r) => r.pendingApprovalIds !== undefined),
        );
      assert.ok(event?.type === "session-v2/rooms/list/ok");
      assert.ok(!JSON.stringify(event).includes("private-test-path"));
      return event.rooms.find((r) => r.id === room.id)?.pendingApprovalIds;
    };
    valid = true;
    assert.deepEqual(await catalog(), ["offline-card"]);
    const inspect = async (roomId: string) => {
      const start = output.length;
      await phone({
        type: "session-v2/rooms/cli/inspectApproval",
        roomId,
        requestId: "offline-card",
        readId: "review-1",
      });
      const event = output.slice(start).find((e) => e.type === "session-v2/rooms/cli/inspectedApproval");
      assert.ok(event?.type === "session-v2/rooms/cli/inspectedApproval");
      assert.equal(event.roomId, roomId);
      assert.equal(event.readId, "review-1");
      return event.req;
    };
    assert.deepEqual((await inspect(room.id))?.input, { file_path: "private-test-path" });
    assert.equal(await inspect("different-room"), undefined);
    const turnId = observed().find((line) => line.startsWith("review-turn "))!.split(" ")[1]!;
    const address = { roomId: room.id, requestId: "offline-card", turnId };
    const decision = { behavior: "deny" as const, message: "skip" };
    assert.equal(await desktop({ op: "approval", ...address, turnId: "old" }), null);
    assert.equal(await desktop({ op: "respond", ...address, turnId: "old", decision }), false);
    assert.deepEqual(await desktop({ op: "approval", ...address }), await inspect(room.id));
    assert.equal(await desktop({ op: "respond", ...address, decision }), true);
    assert.equal(await desktop({ op: "approval", ...address }), null);
    assert.deepEqual(await catalog(), []);
    assert.equal(await inspect(room.id), undefined);
    const packet = { type: "session-v2/rooms/send", roomId: room.id, clientMessageId: "once", text: "first" };
    await phone(packet);
    await phone(packet);
    assert.equal(observed().filter((l) => l === "send first").length, 1);
    await desktop({ op: "close", roomId: room.id });
    const opening = desktop({
      op: "openSession",
      kind: "claude-code",
      mode: "bypassPermissions",
      sessionId,
      cwd,
    });
    // An authorization failure before the native dialog should report the actual error.
    await Promise.race([
      dialog,
      opening.then(() => {
        throw Error("Room opened without approval");
      }),
    ]);
    const cancelled = assert.rejects(opening);
    doc.abort();
    await cancelled;
    assert.equal(observed().includes("start bypassPermissions"), false);
    doc = new AbortController();
    generation++;
    const request = phone({
      type: "session-v2/rooms/cli/openSession",
      kind: "claude-code",
      mode: "bypassPermissions",
      sessionId,
      cwd,
      requestId: "open-1",
    });
    const settled = request.catch(() => {});
    await until(() => output.some((e) => e.type === "session-v2/rooms/cli/approvalRequest"));
    const card = [...output].reverse().find((e) => e.type === "session-v2/rooms/cli/approvalRequest");
    assert.ok(card?.type === "session-v2/rooms/cli/approvalRequest");
    valid = false;
    rooms.left("view");
    await settled;
    await assert.rejects(
      phone({
        type: "session-v2/rooms/cli/respondApproval",
        roomId: card.roomId,
        requestId: card.req.requestId,
        decision: { behavior: "allow" },
      }),
    );
    assert.equal(observed().includes("start bypassPermissions"), false);
    const died = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await died;
    valid = true;
    child = start();
    assert.ok((await list()).some((r) => r.id === room.id && !r.open));
    await phone(packet);
    assert.equal(observed().filter((l) => l === "send first").length, 1);
    const uncertain = { ...packet, text: "crash-during-write", clientMessageId: "uncertain-once" };
    const stopped = new Promise((resolve) => child.once("exit", resolve));
    await assert.rejects(phone(uncertain));
    await stopped;
    child = start();
    await phone(uncertain);
    assert.equal(observed().filter((l) => l === "send crash-during-write").length, 1);
    assert.ok(
      output.some(
        (e) => e.type === "session-v2/rooms/error" && e.clientMessageId === "uncertain-once" && e.uncertain,
      ),
    );
    const linked = (await desktop({
      op: "linked",
      cwd,
      sessionId,
      kind: "claude-code",
    })) as { roomId: string };
    const exit = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exit;
    child = start();
    await desktop({ op: "linked", cwd, sessionId, kind: "claude-code" });
    assert.equal(
      observed().filter((line) => line === "input room-" + linked.roomId + " fixture origin")
        .length,
      1,
    );
    await phone({ ...packet, clientMessageId: "busy", text: "keep-busy", queue: true });
    await phone({ ...packet, clientMessageId: "pending", text: "awaiting-human", queue: true });
    const queues = () =>
      output.filter(
        (e) => e.type === "queue.state" && e.target.kind === "room" && e.target.roomId === room.id,
      );
    await until(() =>
      queues().some(
        (e) =>
          e.type === "queue.state" && e.entries.some((item) => item.clientMessageId === "pending"),
      ),
    );
    const oldQueue = queues().at(-1)!;
    assert.ok(oldQueue.type === "queue.state");
    const retired = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await retired;
    child = start();
    await until(() =>
      queues().some(
        (e) => e.type === "queue.state" && e.epoch !== oldQueue.epoch && e.entries.length === 0,
      ),
    );
    assert.ok(!observed().includes("send awaiting-human"));
  } finally {
    peer!.close();
    child.kill();
  }
  const launcher = fork(here, [root, "launcher"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let pid: number | undefined;
  const launch = roomProcessLauncher(join(root, "guard"), ["room1", "session1"]);
  try {
    pid = await new Promise<number>((resolve, reject) => {
      launcher.once("message", (v) => resolve((v as { pid: number }).pid));
      launcher.once("error", reject);
    });
    await until(() => {
      try {
        return readFileSync(join(root, "running"), "utf8") === "started";
      } catch {
        return false;
      }
    });
    assert.throws(
      () => launch(process.execPath, ["-v"], { env: process.env, cwd: root }),
      /尚未确认退出/,
    );
    const gone = new Promise<void>((r) => launcher.once("exit", () => r()));
    launcher.kill("SIGKILL");
    await gone;
    if (process.platform !== "win32") {
      assert.throws(
        () => launch(process.execPath, ["-v"], { env: process.env, cwd: root }),
        /尚未确认退出/,
      );
      process.kill(pid, "SIGKILL");
      pid = undefined;
    }
    let replacement: ReturnType<typeof launch> | undefined;
    await until(() => {
      try {
        replacement = launch(process.execPath, ["-v"], { env: process.env, cwd: root });
        return true;
      } catch {
        return false;
      }
    });
    await new Promise<void>((r, j) => {
      replacement!.on("exit", (code) => (code === 0 ? r() : j(Error(String(code)))));
      replacement!.on("error", j);
    });
  } finally {
    launcher.kill();
    if (pid)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* It exited with its Windows guard. */
      }
  }
  if (process.platform !== "win32") {
    writeFileSync(cli, cliSource, { mode: 0o700, flag: "wx" });
    writeFileSync(join(root, "dk10-node.sha256"), hashFile(nodeBinary), { flag: "wx" });
    verifyCli();
    const identity = JSON.parse(execFileSync(cli, ["--version"], { encoding: "utf8", cwd }));
    assert.deepEqual(identity, { marker: cliMarker, thread: cliThread, interpreter: nodeBinary });
    console.log("DK10 preflight", identity);
    const executions = () =>
      existsSync(cliLedger)
        ? readFileSync(cliLedger, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    const receipts = () => executions().filter((row) => "input" in row);
    const launches = () => executions().filter((row) => "pid" in row);
    const settled = (roomId: string, count: number) =>
      until(
        () =>
          receipts().length === count &&
          launches().every(({ pid }) => {
            try {
              process.kill(pid, 0);
              return false;
            } catch (error) {
              return (error as NodeJS.ErrnoException).code === "ESRCH";
            }
          }) &&
          observed().filter((line) => line === "finished " + roomId).length === count,
      );
    const closeUtility = async () => {
      const exit = new Promise((resolve) => child.once("exit", resolve));
      peer.close();
      child.kill();
      await exit;
    };
    valid = true;
    child = start("cli-utility");
    try {
      const room = (await desktop({ op: "create", input: { cwd, kind: "codex" } })) as {
        id: string;
      };
      const first = {
        op: "send" as const,
        roomId: room.id,
        text: "from-workbench",
        inputId: "workbench-once",
      };
      assert.deepEqual(await desktop(first), { status: "accepted" });
      await settled(room.id, 1);
      const packet = {
        type: "session-v2/rooms/send",
        roomId: room.id,
        text: "from-phone",
        clientMessageId: "dk10-once",
      };
      await phone(packet);
      await settled(room.id, 2);
      const accepted = () =>
        output.filter(
          (event) => event.type === "session-v2/rooms/accepted" && event.clientMessageId === "dk10-once",
        ).length;
      assert.equal(accepted(), 1);
      await desktop({ op: "close", roomId: room.id });
      await closeUtility();
      child = start("cli-utility");
      await phone(packet);
      assert.equal(accepted(), 2);
      assert.equal(receipts().length, 2);
      assert.equal(launches().length, 2);
      // The window's own message is known by its id after the restart too, and is not run again.
      assert.deepEqual(await desktop({ ...first, op: "checkInput" }), { status: "accepted" });
      assert.deepEqual(await desktop(first), { status: "accepted" });
      assert.equal(launches().length, 2);
      const lost = { ...first, op: "checkInput" as const, inputId: "never-arrived" };
      assert.equal(((await desktop(lost)) as { status: string }).status, "rejected");
      assert.deepEqual(
        await desktop({ ...first, text: "after-cold-reopen", inputId: "workbench-second" }),
        { status: "accepted" },
      );
      await settled(room.id, 3);
      assert.deepEqual(
        receipts().map(({ input }) => input),
        ["from-workbench", "from-phone", "after-cold-reopen"],
      );
      assert.deepEqual(
        launches().map(({ args }) => args.includes("resume")),
        [false, true, true],
      );
      assert(
        executions().every(({ marker, thread }) => marker === cliMarker && thread === cliThread),
      );
      const reader = new RoomMetadata(join(root, "mobile-remote", "rooms"));
      assert.equal(reader.getRoom(room.id)?.claudeSessionId, cliThread);
      console.log(
        "DK10 hosted CLI",
        JSON.stringify({
          launches: launches().length,
          inputs: receipts().map(({ input }) => input),
          phoneAcknowledgements: accepted(),
          originalThread: cliThread,
        }),
      );
    } finally {
      await closeUtility();
    }
  }
  console.log("PASS hosted rooms");
}
