import { fork, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { encodeCwd } from "@cjhyy/code-shell-capability-coding/orchestration";
import {
  roomProcessLauncher,
  RoomHistoryReader,
  type MobileServerEvent,
} from "@cjhyy/code-shell-server/mobile-remote";
import { PrivateHostPeer, type PrivatePort } from "../../src/host/native-peer.js";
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
if (process.argv[3] === "utility") {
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
    read: () => async () => {
      throw Error("Unexpected external read");
    },
    history: {
      roomHistory: async (method, p) => {
        const reader = new RoomHistoryReader(join(root, "mobile-remote", "rooms"));
        assert.equal(reader.rootIdentity, p.rootIdentity);
        if (method !== "rooms/messages" || !("sinceSeq" in p))
          throw Error("Unexpected history page");
        return reader.getMessages(p.roomId, p.sinceSeq) as never;
      },
    },
    createAgent: (room, emit) => {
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
  let peer: PrivateHostPeer;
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
  const start = () => {
    const child = fork(here, [root, "utility"], {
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
    await phone({ type: "room.list" });
    assert.ok(
      output.some((e) => e.type === "room.list.ok" && e.rooms.some((r) => r.id === room.id)),
    );
    // Desktop is already waiting in a room that this phone has never opened.
    rooms.left("view");
    valid = false;
    await desktop({ op: "send", roomId: room.id, text: "needs-review" });
    await until(() =>
      output.some((e) => e.type === "ccRoom.approvalRequest" && e.req.requestId === "offline-card"),
    );
    const catalog = async () => {
      const start = output.length;
      await phone({ type: "room.list", includePendingApprovals: true });
      const event = output
        .slice(start)
        .find(
          (e) =>
            e.type === "room.list.ok" && e.rooms.some((r) => r.pendingApprovalIds !== undefined),
        );
      assert.ok(event?.type === "room.list.ok");
      assert.ok(!JSON.stringify(event).includes("private-test-path"));
      return event.rooms.find((r) => r.id === room.id)?.pendingApprovalIds;
    };
    valid = true;
    assert.deepEqual(await catalog(), ["offline-card"]);
    const inspect = async (roomId: string) => {
      const start = output.length;
      await phone({
        type: "ccRoom.inspectApproval",
        roomId,
        requestId: "offline-card",
        readId: "review-1",
      });
      const event = output.slice(start).find((e) => e.type === "ccRoom.inspectedApproval");
      assert.ok(event?.type === "ccRoom.inspectedApproval");
      assert.equal(event.roomId, roomId);
      assert.equal(event.readId, "review-1");
      return event.req;
    };
    assert.deepEqual((await inspect(room.id))?.input, { file_path: "private-test-path" });
    assert.equal(await inspect("different-room"), undefined);
    await desktop({
      op: "respond",
      roomId: room.id,
      requestId: "offline-card",
      decision: { behavior: "deny", message: "skip" },
    });
    assert.deepEqual(await catalog(), []);
    assert.equal(await inspect(room.id), undefined);
    const packet = { type: "room.send", roomId: room.id, clientMessageId: "once", text: "first" };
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
      type: "ccRoom.openSession",
      kind: "claude-code",
      mode: "bypassPermissions",
      sessionId,
      cwd,
      requestId: "open-1",
    });
    const settled = request.catch(() => {});
    await until(() => output.some((e) => e.type === "ccRoom.approvalRequest"));
    const card = [...output].reverse().find((e) => e.type === "ccRoom.approvalRequest");
    assert.ok(card?.type === "ccRoom.approvalRequest");
    valid = false;
    rooms.left("view");
    await settled;
    await assert.rejects(
      phone({
        type: "ccRoom.respondApproval",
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
        (e) => e.type === "room.error" && e.clientMessageId === "uncertain-once" && e.uncertain,
      ),
    );
    const linked = (await desktop({
      op: "linked",
      cwd,
      sessionId,
      kind: "claude-code",
    })) as { roomId: string };
    const snapshot = (await desktop({
      op: "subscribe",
      roomId: linked.roomId,
      sessionId,
      cwd,
      kind: "claude-code",
    })) as { active: boolean; messages: unknown[] };
    assert.ok(snapshot.active);
    assert.ok(snapshot.messages.length > 0);
    await phone({
      type: "ccRoom.subscribeTranscript",
      roomId: linked.roomId,
      sessionId,
      cwd,
      kind: "claude-code",
      limit: 10,
    });
    const count = () => output.filter((e) => e.type === "ccRoom.transcriptSubscribed").length;
    const before = count();
    assert.ok(before > 0);
    const exit = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exit;
    child = start();
    await until(() => count() > before);
    await desktop({ op: "unsubscribe", roomId: linked.roomId });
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
  console.log("PASS hosted rooms");
}
