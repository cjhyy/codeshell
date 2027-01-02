import { roomLogs } from "./journal.fixture.js";
import { readSessionAttachment } from "@cjhyy/code-shell-host/session-v2";
import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { installFixtureNetworkGuard } from "../../../../../tests/helpers/network-fixture.js";
import type { ClaimedMobileUpload } from "@cjhyy/code-shell-server/mobile-remote";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import type { RoomRuntimeEvent } from "./runtime.js";

const thread = "controlled-room-thread";
const appServer = String.raw`
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [dir, thread] = process.argv.slice(2);
if (process.cwd() !== dir || thread !== "controlled-room-thread") process.exit(40);
appendFileSync(dir+"/launches", (process.argv.some(s => s.startsWith("projects=")) ? "restricted" : "ordinary")+"\n");
const send = (row) => console.log(JSON.stringify(row));
writeFileSync(dir+"/identity", thread + " room-appserver-fixture");
let approving;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === "old-approval" || id === "current-approval") {
    appendFileSync(dir+"/decisions", JSON.stringify({id, decision:result?.decision})+"\n");
    if (id === "current-approval" && approving) {
      send({ method:"turn/completed", params:{threadId:thread,turn:{id:approving,status:"completed"}} });
      approving=undefined;
    }
    continue;
  }
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start" || method === "thread/resume") send({ id, result: { thread: { id: thread } } });
  if (method === "thread/backgroundTerminals/list") send({ id, result: {data:[]} });
  if (method !== "turn/start") continue;
  if (params.threadId !== thread) throw Error("wrong thread");
  const input = params.input[0].text;
  const turnId = "turn-" + id;
  const images = params.input.filter(x=>x.type==="localImage").map(x=>{
    const image = realpathSync(x.path);
    if(!image.startsWith(dir+"/") && !image.startsWith(dir+"\\"))
      throw Error("image outside fixture");
    return readFileSync(image).toString("base64");
  });
  appendFileSync(dir+"/received", JSON.stringify({ input, inputId: params.clientUserMessageId, ...(images.length && {images}) })+"\n");
  const started = { method: "turn/started", params: { threadId: thread, turn: { id: turnId } } };
  if (input === "approval") {
    approving=turnId;
    // A single pipe read can contain the start answer and both requests.
    // A delayed announcement of another turn must never own this approval.
    const batch = [
      started,
      {method:"turn/started",params:{threadId:thread,turn:{id:"retired"}}},
      {id,result:{turn:{id:turnId}}},
      {id:"old-approval",method:"item/commandExecution/requestApproval",params:{threadId:thread,turnId:"retired",itemId:"old",command:"old fixture action"}},
      {id:"current-approval",method:"item/commandExecution/requestApproval",params:{threadId:thread,turnId,itemId:"current",command:"current fixture action"}},
    ];
    process.stdout.write(batch.map(row => JSON.stringify(row)+"\n").join(""));
    continue;
  }
  send(started);
  send({ method: "item/agentMessage/delta", params: { threadId: "foreign", turnId, delta: "wrong" } });
  send({ method: "item/agentMessage/delta", params: { threadId: thread, turnId, delta: "reply to "+input } });
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status: "completed" } } });
  if (input === "mobile") {
    const release = setInterval(() => {
      if (!existsSync(dir+"/release")) return;
      clearInterval(release);
      send({ id, result: { turn: { id: turnId } } });
    }, 15);
  } else send({ id, result: { turn: { id: turnId } } });
}
`;

test("the assembled Codex room waits for turn/start before recording a phone input", async () => {
  const network = installFixtureNetworkGuard();
  try {
    await testRoom(network);
  } finally {
    network.restore();
  }
});

async function testRoom(network: ReturnType<typeof installFixtureNetworkGuard>) {
  const { setProjectTrustResolver } = await import("@cjhyy/code-shell-core/internal");
  const { ToolRegistry } = await import("@cjhyy/code-shell-core");
  const { createOwnedRooms } = await import("./runtime.js");
  const { workbenchRoomActions } = await import("./workbench.js");
  const { roomPhoneActions } = await import("./phone.js");
  const { createCodexThreadWriter, roomInputReceipt, RoomManager } =
    await import("@cjhyy/code-shell-host/external-rooms");
  const { MobileUploadService, parseMobileClientEvent } =
    await import("@cjhyy/code-shell-server/mobile-remote");
  const { NativeRooms } = await import("../../main/desktop-host/rooms-client.js");
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "shared-room-appserver-")));
  const script = join(cwd, "app-server.mjs");
  writeFileSync(script, appServer, { flag: "wx" });
  const command = realpathSync(process.execPath);
  const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const interpreter = hash(command);
  const expected = hash(script);
  const data = join(cwd, "rooms-data");
  mkdirSync(data);
  let releases = 0;
  const events: MobileServerEvent[] = [];
  const roomEvents: RoomRuntimeEvent[] = [];
  const writers = join(data, "writers");
  const logs = roomLogs(join(data, "sessions"));
  const { SessionLiveDecisions } = await import("@cjhyy/code-shell-host/session-v2");
  const decisions = new SessionLiveDecisions({ publish: () => true });
  const rooms = createOwnedRooms({
    decisions,
    journal: logs.journal,
    codexThreadWriter: (claim) => createCodexThreadWriter(writers, claim),
    directory: data,
    sessions: cwd,
    confirm: async () => ({ approved: false }),
    externalRuntimeModels: async () => [],
    emit(event) {
      roomEvents.push(event);
    },
    codexRoomLaunch: async () => ({
      options: {
        registry: new ToolRegistry({ builtinTools: [] }),
        presetRules: [],
        projectTrusted: false,
        visibility: { cwd, host: "desktop", hasGoal: false, isSubAgent: false },
        codexClient: { command, args: [script, cwd, thread], env: { ...process.env, CODEX_HOME: data } },
      },
      assertCurrent() {
        expect(realpathSync(command)).toBe(command);
        expect(hash(command)).toBe(interpreter);
        expect(realpathSync(script)).toBe(script);
        expect(hash(script)).toBe(expected);
        const identity = join(cwd, "identity");
        if (existsSync(identity))
          expect(readFileSync(identity, "utf8")).toBe(thread + " room-appserver-fixture");
      },
      canApproveNative(request) {
        return (
          request.method === "item/commandExecution/requestApproval" &&
          (request.params as { command?: unknown }).command === "current fixture action"
        );
      },
      release() {
        releases++;
      },
    }),
  });
  const room = rooms.manager.createRoom({ cwd, kind: "codex", claudeSessionId: thread });
  const uploads = new MobileUploadService({ rootDir: join(data, "uploads"), cleanupIntervalMs: 0 });
  const signal = new AbortController().signal;
  const server = createServer((req, res) => void uploads.acceptPut(req.url!.slice(1), req, res));
  const upload = (action: string, device: string, id: string, claimId?: string) =>
    native.handle("rooms/upload", { action, device, id, claimId }, signal);
  const desktop = workbenchRoomActions(rooms, async () => [], () => phone.computer);
  const phone = roomPhoneActions(rooms, {
    authorize: async () => {},
    send: (_scope, _id, event) => events.push(event),
    uploads: {
      claim: (device, id) => upload("claim", device, id) as Promise<ClaimedMobileUpload>,
      release: async (device, id, claim) => {
        await upload("release", device, id, claim);
      },
      retain: async (device, id) => {
        await upload("retain", device, id);
      },
      discard: async (device, id) => {
        await upload("discard", device, id);
      },
    },
    settle: async (device, claims, action) => {
      for (const claim of claims) await upload(action, device, claim.uploadId, claim.claimId);
      if (action === "finalize") throw Error("lost spool response");
    },
    projects: async () => {},
    history: rooms.manager,
    read: async () => {
      throw Error("unexpected history read");
    },
  });
  const native = new NativeRooms(
    () =>
      ({
        call: (method: string, input: Parameters<typeof phone.handle>[0], active: AbortSignal) => {
          expect(method).toBe("rooms/phone");
          return phone.handle(input, active);
        },
      }) as never,
    {
      remote: { isTrustedDevice: () => true, hasAuthenticatedViewer: () => true },
      uploads,
    } as never,
  );
  const history = () =>
    logs
      .read(room.id)
      .filter(
        (e) =>
          e.type === "session_user_message" ||
          e.type === "text_delta" ||
          e.type === "turn_complete",
      );
  const wait = async (condition: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await Bun.sleep(10);
    }
    throw new Error("did not observe fixture step");
  };
  const seen = () =>
    readFileSync(join(cwd, "received"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const owner = createCodexThreadWriter(writers);
  let child: import("node:child_process").ChildProcess | undefined;
  try {
    await uploads.ready();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing port");
    network.allowOrigin("http://127.0.0.1:" + address.port);
    // Synthetic 1x1 PNG pixels, in RGB order.
    const images = [
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
    ];
    const binding = { roomId: room.id, sessionId: thread, inputId: "phone-id" };
    const putImages = () =>
      Promise.all(
        images.map(async (image, index) => {
          const bytes = Buffer.from(image, "base64");
          const meta = {
            clientId: String(index),
            name: index + ".png",
            mime: "image/png",
            size: bytes.length,
          };
          const { uploadId } = uploads.begin("phone", meta, binding);
          const put = await fetch("http://127.0.0.1:" + address.port + "/" + uploadId, {
            method: "PUT",
            redirect: "error",
            headers: { "Content-Type": meta.mime },
            body: bytes,
          });
          expect(put.ok).toBe(true);
          await put.text();
          return { ...meta, transport: "upload" as const, uploadId };
        }),
      );
    // Simulate the same phone selecting the same files for a manual retry.
    const refused = await putImages();
    const attachments = await putImages();
    // End HTTP before opening Bun stdio pipes (implemented as net.Socket).
    server.close();
    network.restore();
    child = owner.launch(
      command,
      ["-e", "console.log('fixture');setInterval(()=>{},1000)"],
      { cwd },
      thread,
    );
    await once(child.stdout!, "data");
    const event = {
      type: "session-v2/rooms/send" as const,
      roomId: room.id,
      expectedSessionId: thread,
      clientMessageId: "phone-id",
      text: "mobile",
      attachments,
      queue: true as const,
    };
    const submit = (input: unknown, deviceId = "phone", viewerId = "view") => {
      const parsed = parseMobileClientEvent(JSON.parse(JSON.stringify(input)));
      if (!parsed) throw Error("fixture failed validation");
      return native.phone({ ...parsed, deviceId, viewerId });
    };
    const check = { type: "session-v2/rooms/check", requestId: "check", roomId: room.id, sessionId: thread };
    phone.presence(["phone", "second"]);
    // Observing a logical room must not be mistaken for an acquired CLI writer.
    expect(rooms.manager.open(room.id).status).toBe("running");
    expect(existsSync(join(cwd, "identity"))).toBe(false);
    await submit(check);
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/checked", writer: "occupied" });
    await submit({ ...event, expectedSessionId: "different" });
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/error", delivery: "rejected" });
    await submit(event, "second", "other");
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/error" });
    await submit({ ...event, attachments: refused });
    await wait(() => events.some((e) => e.type === "session-v2/rooms/error" && e.reason === "writer_occupied"));
    expect(
      events.filter((e) => e.type === "session-v2/rooms/error" && e.reason === "writer_occupied"),
    ).toHaveLength(1);
    expect(history()).toHaveLength(0);
    owner.assertCurrent(thread);
    for (const file of refused) {
      expect(() => uploads.claim("phone", file.uploadId, undefined, binding)).toThrow();
    }
    const exited = once(child, "exit");
    child.kill();
    await exited;
    await submit(check);
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/checked", writer: "clear" });
    const config = join(data, "config.toml");
    let choice: boolean | undefined = true;
    setProjectTrustResolver(() => choice);
    const doc = { id: 1, key: "fixture", assertCurrent() {} };
    // The turn before it may still be letting go of the room; the message then waits its turn.
    const say = async (text: string) => {
      const sent = await desktop.run(
        { op: "send", roomId: room.id, text, inputId: "desktop-" + text },
        doc,
      );
      expect(["accepted", "queued"]).toContain((sent as { status: string }).status);
    };
    await say("desktop");
    await wait(() => history().at(-1)?.type === "turn_complete");
    expect(history().map((row) => (row.type === "turn_complete" ? row.reason : row.text))).toEqual([
      "desktop",
      "reply to desktop",
      "completed",
    ]);
    expect(rooms.manager.getRoom(room.id)?.claudeSessionId).toBe(thread);

    writeFileSync(config, `[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`);
    choice = false;
    await submit(event);
    await wait(() => seen().length === 2);
    expect(events.filter((e) => e.type === "session-v2/rooms/accepted")).toHaveLength(0);
    expect(history()).toHaveLength(3);
    const lookup = {
      ...check,
      input: { clientMessageId: event.clientMessageId, text: event.text, attachments },
    };
    await submit(lookup);
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/checked", delivery: "unknown" });
    await submit(event, "phone", "reconnected");
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/error", uncertain: true });
    phone.left("view");
    writeFileSync(join(cwd, "release"), "");
    await wait(() => history().length === 6 && history().at(-1)?.type === "turn_complete");
    await submit(lookup, "second", "other");
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/checked", delivery: "unknown" });
    // The original viewer lost this reply. Only the accepted record counts after reconnect.
    await wait(() => events.some((e) => e.type === "session-v2/rooms/accepted"));
    await submit({ ...lookup, input: { ...lookup.input, text: "different" } }, "phone", "renewed");
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/checked", delivery: "unknown" });
    await submit(lookup, "phone", "renewed");
    expect(events.at(-1)).toMatchObject({ type: "session-v2/rooms/checked", delivery: "accepted" });
    await submit(event, "phone", "renewed");
    const cold = new RoomManager({
      rootDir: join(data, "rooms"),
      createAgent: () => {
        throw Error("no launch permitted");
      },
    });
    await cold.prepareInputReceipts(room.id);
    const input = logs
      .read(room.id)
      .find((e) => e.type === "session_user_message" && e.text === "mobile");
    if (input?.type !== "session_user_message") throw Error("missing mobile turn");
    const files = input.historyAttachments?.files;
    expect(files).toHaveLength(3);
    for (const [index, file] of files!.entries()) {
      expect(file).toMatchObject({ width: 1, height: 1 });
      const signal = new AbortController().signal;
      const found = await readSessionAttachment(cwd, "room-" + room.id, file, signal);
      expect(found.status).toBe("ok");
      if (found.status === "ok")
        expect(Buffer.from(found.bytes).toString("base64")).toBe(images[index]!);
      expect((await readSessionAttachment(cwd, "other", file, signal)).status).not.toBe("ok");
    }
    expect(
      cold.hasAcceptedInput(room.id, roomInputReceipt(event, event.clientMessageId, "phone")),
    ).toBe(true);
    expect(events.filter((e) => e.type === "session-v2/rooms/accepted")).toHaveLength(2);
    expect(
      history()
        .slice(3)
        .map((row) => (row.type === "turn_complete" ? row.reason : row.text)),
    ).toEqual(["mobile", "reply to mobile", "completed"]);
    expect(seen()).toEqual([
      { input: "desktop", inputId: expect.any(String) },
      { input: "mobile", inputId: "phone-id", images },
    ]);

    choice = undefined;
    await say("approval");
    await wait(() => roomEvents.some((event) => event.type === "session-v2/rooms/cli/approvalRequest"));
    const requests = roomEvents.filter((event) => event.type === "session-v2/rooms/cli/approvalRequest");
    expect(requests).toHaveLength(1);
    const requestId = requests[0]!.req.requestId;
    const turnId = decisions.find("room-" + room.id, requestId)?.runId;
    expect(turnId).toBeTruthy();
    expect(requests[0]!.req.input).toMatchObject({ command: "current fixture action" });
    expect(
      await desktop.run(
        {
          op: "respond",
          roomId: room.id,
          requestId,
          turnId: turnId!,
          decision: { behavior: "allow" },
        },
        doc,
      ),
    ).toBe(true);
    expect(decisions.find("room-" + room.id, requestId)).toBeUndefined();
    await wait(() =>
      history()
        .slice(6)
        .some((row) => row.type === "turn_complete"),
    );
    expect(
      readFileSync(join(cwd, "decisions"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { id: "old-approval", decision: "decline" },
      { id: "current-approval", decision: "accept" },
    ]);
    writeFileSync(config, "");
    const count = history().length;
    await say("again");
    await wait(() => history().slice(count).some(row => row.type === "turn_complete"));
    expect(readFileSync(join(cwd, "launches"), "utf8").trim().split("\n")).toEqual([
      "ordinary", "restricted", "ordinary", "restricted",
    ]);
    expect(rooms.manager.getRoom(room.id)?.claudeSessionId).toBe(thread);
  } finally {
    setProjectTrustResolver(null);
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (server.listening) server.close();
    await uploads.dispose();
    phone.close();
    rooms.manager.close(room.id);
    await rooms.manager.settleSessionRoom(thread, "codex");
    rmSync(cwd, { recursive: true, force: true });
  }
  expect(releases).toBe(4);
}
