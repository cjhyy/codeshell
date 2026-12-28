import { expect, test } from "bun:test";
import { GatewayClient } from "./gateway-client.js";
import { GatewayReader, gatewayFrames } from "./gateway-frames.js";

const study = { hostId: "study", environmentId: "one" };
const office = { hostId: "office", environmentId: "two" };
const signal = new AbortController().signal;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function harness() {
  const sent: Record<string, unknown>[] = [];
  const sockets: ReturnType<typeof create>[] = [];
  function create() {
    const socket = {
      readyState: 1,
      bufferedAmount: 0,
      onmessage: (e: { data: string }) => {
        void e;
      },
      onopen: () => {},
      onclose: () => {},
      send(raw: string) {
        sent.push(JSON.parse(raw));
      },
      close() {
        socket.readyState = 3;
      },
      receive(frame: object) {
        socket.onmessage({ data: JSON.stringify(frame) });
      },
    };
    return socket;
  }
  const client = new GatewayClient({
    deviceId: "phone",
    socket: async () => {
      const ws = create();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });
  async function welcome() {
    await tick();
    const ws = sockets.at(-1)!;
    ws.onopen();
    expect(sent.at(-1)).toEqual({ type: "hello", versions: [1] });
    ws.receive({
      type: "welcome",
      version: 1,
      revision: 0,
      deviceId: "phone",
      computers: [study, office],
    });
    await tick();
    return ws;
  }
  return { client, sent, sockets, welcome };
}

test("two computers share one socket, retain early auth, and close independently", async () => {
  const { client, sockets, sent, welcome } = harness();
  try {
    const a = client.prepare(study, signal);
    const b = client.prepare(office, signal);
    const ws = await welcome();
    expect(sockets.length).toBe(1);
    for (const op of sent.filter((e) => e.type === "open").reverse()) {
      ws.receive({ ...op, type: "opened", channelId: op.hostId });
      ws.receive({ type: "msg", channelId: op.hostId, data: "auth:" + op.hostId });
    }
    await Promise.all([a, b]);
    const first = client.openSocket(study),
      second = client.openSocket(office);
    const seen: string[] = [];
    first.onmessage = (e) => seen.push(e.data);
    second.onmessage = (e) => seen.push(e.data);
    await tick();
    expect(seen).toEqual(["auth:study", "auth:office"]);
    ws.receive({
      type: "part",
      channelId: "study",
      index: 1,
      count: 2,
      messageId: "bad",
      data: "x",
    });
    expect(first.readyState).toBe(3);
    expect(() => first.send("no replay")).toThrow();
    second.send("once");
    expect(sent.at(-1)).toEqual({ type: "msg", channelId: "office", data: "once" });
    ws.receive({ type: "closed", scope: "connection", reason: "device_revoked" });
    expect(second.readyState).toBe(3);
    expect(() => client.channel(office)).toThrow();
    expect(sent.filter((e) => e.type === "msg")).toHaveLength(1);
  } finally {
    client.close();
  }
});

test("confirmation is single-use and never follows a replaced connection", async () => {
  const { client, welcome, sent } = harness();
  try {
    let allow!: (value: string) => void;
    const confirmation = new Promise<string>((resolve) => {
      allow = resolve;
    });
    const task = client.prepare(study, signal, () => confirmation);
    const ws = await welcome();
    ws.receive({
      type: "refused",
      requestId: sent.at(-1)!.requestId,
      reason: "confirm_required",
      challengeId: "once",
      methods: ["passkey"],
    });
    await tick();
    ws.onclose();
    allow("discard");
    await expect(task).rejects.toThrow("gateway_unavailable");
    expect(sent.some((e) => e.proof)).toBe(false);
    const retry = client.prepare(study, signal);
    const next = await welcome();
    ws.receive({ type: "opened", channelId: "stale", requestId: sent.at(-1)!.requestId, ...study });
    next.receive({ type: "event", name: "devices_changed", revision: 2 });
    await expect(retry).rejects.toThrow("invalid_message");
    expect(() => client.channel(study)).toThrow();
  } finally {
    client.close();
  }
});

test("escaped and multilingual payloads stay below the encoded wire limit", () => {
  const data = JSON.stringify({ text: '中文🥝"\\\n'.repeat(22000) });
  const frames = gatewayFrames("id", data, 1048576, "1");
  expect(frames.length).toBeGreaterThan(1);
  const reader = new GatewayReader(1048576);
  let result;
  for (const raw of frames) {
    expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(65536);
    result = reader.read(JSON.parse(raw));
  }
  expect(result).toBe(data);
  expect(() => gatewayFrames("id", data, 32, "1")).toThrow();
  reader.read(JSON.parse(frames[0]!));
  expect(() => reader.read(JSON.parse(frames[0]!))).toThrow();
});

test("only contiguous snapshot pages of the same device and revision enable opens", async () => {
  for (const bad of [
    undefined,
    { page: 2 },
    { revision: 1 },
    { deviceId: "another" },
    { computers: [study] },
  ]) {
    const { client, sockets, sent } = harness();
    try {
      const task = client.prepare(office, signal);
      await tick();
      const ws = sockets[0]!;
      ws.onopen();
      ws.receive({
        type: "welcome",
        version: 1,
        revision: 0,
        deviceId: "phone",
        page: 0,
        pages: 2,
        computers: [study],
      });
      await tick();
      expect(sent).toHaveLength(1);
      ws.receive({
        type: "event",
        name: "snapshot_page",
        revision: 0,
        deviceId: "phone",
        page: 1,
        pages: 2,
        computers: [office],
        ...bad,
      });
      if (bad) {
        await expect(task).rejects.toThrow();
        continue;
      }
      await tick();
      expect(sent.at(-1)?.hostId).toBe(office.hostId);
      ws.receive({ ...sent.at(-1), type: "opened", channelId: "ok" });
      expect((await task).id).toBe("ok");
    } finally {
      client.close();
    }
  }
});

test("two separately authorized desktop views never receive the other viewer's messages", async () => {
  const { client, sent, welcome } = harness();
  try {
    const both = ["a", "b"].map((viewId) => client.prepare({ ...study, viewId }, signal));
    const ws = await welcome();
    for (const req of sent.filter((r) => r.type === "open")) {
      ws.receive({ ...req, type: "opened", channelId: req.viewId, expiresAt: Date.now() + 5000 });
    }
    const [a, b] = await Promise.all(both);
    const messages: string[] = [];
    a!.onmessage = (e) => messages.push("a" + e.data);
    b!.onmessage = (e) => messages.push("b" + e.data);
    a!.activate();
    b!.activate();
    ws.receive({ type: "msg", channelId: "a", data: "1" });
    a!.close();
    ws.receive({ type: "msg", channelId: "b", data: "2" });
    expect(messages).toEqual(["a1", "b2"]);
  } finally {
    client.close();
  }
});
