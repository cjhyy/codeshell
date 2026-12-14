import { expect, test } from "bun:test";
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
import { ToolRegistry, type MobileServerEvent } from "@cjhyy/code-shell-core";
import { createOwnedRooms, type RoomRuntimeEvent } from "./runtime.js";
import { workbenchRoomActions } from "./workbench.js";
import { roomPhoneActions } from "./phone.js";

const thread = "controlled-room-thread";
const appServer = String.raw`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [dir, thread] = process.argv.slice(2);
if (process.cwd() !== dir || thread !== "controlled-room-thread") process.exit(40);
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
  if (method === "thread/start") send({ id, result: { thread: { id: thread } } });
  if (method === "thread/backgroundTerminals/list") send({ id, result: {data:[]} });
  if (method !== "turn/start") continue;
  if (params.threadId !== thread) throw Error("wrong thread");
  const input = params.input[0].text;
  const turnId = "turn-" + id;
  appendFileSync(dir+"/received", JSON.stringify({ input, inputId: params.clientUserMessageId })+"\n");
  send({ method: "turn/started", params: { threadId: thread, turn: { id: turnId } } });
  if (input === "approval") {
    approving=turnId;
    send({id,result:{turn:{id:turnId}}});
    send({id:"old-approval",method:"item/commandExecution/requestApproval",params:{threadId:thread,turnId:"retired",itemId:"old",command:"old fixture action"}});
    send({id:"current-approval",method:"item/commandExecution/requestApproval",params:{threadId:thread,turnId,itemId:"current",command:"current fixture action"}});
    continue;
  }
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
  const rooms = createOwnedRooms({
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
        codexClient: { command, args: [script, cwd, thread] },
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
  const room = rooms.manager.createRoom({ cwd, kind: "codex" });
  const desktop = workbenchRoomActions(rooms, async () => []);
  const phone = roomPhoneActions(rooms, {
    authorize: async () => {},
    send: (_scope, _id, event) => events.push(event),
    uploads: {
      claim: async () => {
        throw Error("unexpected upload");
      },
      release: async () => {},
      retain: async () => {},
      discard: async () => {},
    },
    settle: async () => {},
    projects: async () => {},
    history: rooms.manager,
    read: async () => {
      throw Error("unexpected history read");
    },
  });
  const history = () =>
    rooms.manager.getMessages(room.id).filter((row) => row.type !== "room_created");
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
  try {
    const doc = { id: 1, key: "fixture", assertCurrent() {} };
    expect(await desktop.run({ op: "send", roomId: room.id, text: "desktop" }, doc)).toBe(true);
    await wait(() => history().at(-1)?.type === "turn_end");
    expect(history().map((row) => row.text ?? row.reason)).toEqual([
      "desktop",
      "reply to desktop",
      "completed",
    ]);
    expect(rooms.manager.getRoom(room.id)?.claudeSessionId).toBe(thread);

    const signal = new AbortController().signal;
    const send = {
      type: "room.send" as const,
      roomId: room.id,
      clientMessageId: "phone-id",
      deviceId: "phone",
      viewerId: "view",
      text: "mobile",
    };
    const pending = phone.handle(send, signal);
    await wait(() => seen().length === 2);
    expect(events.filter((e) => e.type === "room.accepted")).toHaveLength(0);
    expect(history()).toHaveLength(3);
    writeFileSync(join(cwd, "release"), "");
    await pending;
    await wait(() => history().at(-1)?.type === "turn_end");
    await phone.handle(send, signal);
    expect(events.filter((e) => e.type === "room.accepted")).toHaveLength(2);
    expect(
      history()
        .slice(3)
        .map((row) => row.text ?? row.reason),
    ).toEqual(["mobile", "reply to mobile", "completed"]);
    expect(seen()).toEqual([
      { input: "desktop", inputId: expect.any(String) },
      { input: "mobile", inputId: "phone-id" },
    ]);

    expect(await desktop.run({ op: "send", roomId: room.id, text: "approval" }, doc)).toBe(true);
    await wait(() => roomEvents.some((event) => event.type === "ccRoom.approvalRequest"));
    const requests = roomEvents.filter((event) => event.type === "ccRoom.approvalRequest");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.req.input).toMatchObject({ command: "current fixture action" });
    expect(
      await desktop.run(
        {
          op: "respond",
          roomId: room.id,
          requestId: requests[0]!.req.requestId,
          decision: { behavior: "allow" },
        },
        doc,
      ),
    ).toBe(true);
    await wait(() =>
      history()
        .slice(6)
        .some((row) => row.type === "turn_end"),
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
  } finally {
    phone.close();
    rooms.manager.close(room.id);
    await rooms.manager.settleSessionRoom(thread, "codex");
    rmSync(cwd, { recursive: true, force: true });
  }
  expect(releases).toBe(1);
});
