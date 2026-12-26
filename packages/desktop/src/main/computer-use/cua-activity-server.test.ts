import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { CuaActivityTracker } from "./cua-activity.js";
import { CuaActivityChannel } from "./cua-activity-proxy.js";
import {
  createCuaActivityServer,
  parseCompanionNotice,
  parseCompanionOperation,
  type CompanionNotice,
  type CompanionOperation,
} from "./cua-activity-server";

test("a scroll carries its four possible directions through the activity channel", () => {
  const tracker = new CuaActivityTracker("scroll");
  for (const direction of ["up", "down", "left", "right"]) {
    const event = tracker.begin({
      id: direction,
      method: "tools/call",
      params: { name: "scroll", arguments: { direction } },
    });
    expect(parseCompanionOperation(event)?.scrollDirection).toBe(direction);
    expect(parseCompanionOperation({ ...event, action: "click" })).not.toHaveProperty(
      "scrollDirection",
    );
    expect(
      parseCompanionOperation({ ...event, scrollDirection: "arbitrary text" }),
    ).not.toHaveProperty("scrollDirection");
  }
});

test("only click starts carry the allowed click variants", () => {
  const tracker = new CuaActivityTracker("clicks");
  for (const [id, name, args, variant] of [
    ["simple", "click", {}, undefined],
    ["double", "double_click", {}, "double"],
    ["pair", "click", { count: 2 }, "double"],
    ["menu", "right_click", {}, "context"],
    ["right", "click", { button: "right" }, "context"],
  ] as const) {
    const event = tracker.begin({ id, method: "tools/call", params: { name, arguments: args } });
    expect(parseCompanionOperation(event)?.clickVariant).toBe(variant);
    expect(parseCompanionOperation({ ...event, phase: "end" })?.clickVariant).toBeUndefined();
    expect(parseCompanionOperation({ ...event, action: "scroll" })?.clickVariant).toBeUndefined();
    expect(
      parseCompanionOperation({ ...event, clickVariant: "arbitrary text" })?.clickVariant,
    ).toBeUndefined();
  }
});

test("activity payload contains only bounded presentation metadata", () => {
  const value = parseCompanionOperation({
    id: "one",
    action: "type",
    phase: "start",
    capture: false,
    target: { x: -10, y: 20 },
    text: "private input",
    script: "private script",
  });
  expect(value).toEqual({
    id: "one",
    action: "type",
    phase: "start",
    capture: false,
    target: { x: -10, y: 20 },
  });
  expect(parseCompanionOperation({ ...value, target: { x: Infinity, y: 0 } })).toBeNull();
  expect(parseCompanionOperation({ ...value, id: "x".repeat(161) })).toBeNull();
  expect(parseCompanionOperation({ ...value, action: "execute" })).toBeNull();
  expect(parseCompanionOperation({ ...value, phase: "update" })).toBeNull();
  expect(
    parseCompanionOperation({ ...value, phase: "update", targetSource: "native-cursor" }),
  ).toMatchObject({ phase: "update", targetSource: "native-cursor" });
  expect(
    parseCompanionOperation({
      ...value,
      phase: "update",
      targetSource: "native-cursor",
      capture: true,
    }),
  ).toBeNull();
  expect(parseCompanionOperation({ ...value, targetSource: "element" })?.targetSource).toBe(
    "element",
  );
  // An element frame may only open a value write, never move a running one.
  expect(
    parseCompanionOperation({ ...value, phase: "update", targetSource: "element" }),
  ).toBeNull();
  const avoidRect = { x: -2000, y: 100, width: 300, height: 80, label: "private field" };
  expect(parseCompanionOperation({ ...value, avoidRect })?.avoidRect).toEqual({
    x: -2000,
    y: 100,
    width: 300,
    height: 80,
  });
  for (const invalid of [
    null,
    { ...avoidRect, width: 0 },
    { ...avoidRect, height: -1 },
    { ...avoidRect, x: NaN },
    { ...avoidRect, width: 100_001 },
    { ...avoidRect, x: 99_999, width: 2 },
  ])
    expect(parseCompanionOperation({ ...value, avoidRect: invalid })).toBeNull();
});

test("native target updates stay inside the active operation and disconnect releases its latest target", async () => {
  const events: CompanionOperation[] = [];
  const server = await createCuaActivityServer((event) => {
    events.push(event);
  });
  const socket = createConnection(server.socketPath);
  let replies = 0;
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString();
    while (buffer.includes("\n")) {
      replies += 1;
      buffer = buffer.slice(buffer.indexOf("\n") + 1);
    }
  });
  socket.on("error", () => {});
  try {
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    const update = {
      id: "operation",
      action: "click",
      phase: "update",
      capture: false,
      target: { x: -1900, y: 700 },
      targetSource: "native-cursor",
      avoidRect: { x: -2000, y: 650, width: 300, height: 100 },
    };
    const send = (value: unknown) =>
      socket.write(JSON.stringify({ token: server.token, ...(value as object) }) + "\n");
    send(update); // An update cannot create an operation.
    send({ ...update, phase: "start", target: undefined });
    send({ ...update, action: "type" }); // Nor change its semantic identity.
    send(update);
    const drag = {
      ...update,
      id: "cleared",
      action: "drag",
      targetSource: "pixel",
      window: { x: 0, y: 0, width: 480, height: 400 },
    };
    send({ ...drag, phase: "start" });
    send({ ...drag, target: { x: 100, y: 300 }, avoidRect: undefined, dragDurationMs: 850 });
    const deadline = Date.now() + 1_000;
    while (replies < 6 && Date.now() < deadline) await Bun.sleep(5);
    expect(replies).toBe(6);
    expect(events.map((event) => event.phase)).toEqual(["start", "update", "start", "update"]);
    expect(events[1]?.avoidRect).toEqual(update.avoidRect);
    expect(events[3]?.avoidRect).toBeUndefined();
    expect(events[3]?.dragDurationMs).toBe(850);
    socket.destroy();
    await server.close();
    expect(events.find((event) => event.id === "operation" && event.phase === "end")).toMatchObject(
      {
        id: "operation",
        phase: "end",
        target: update.target,
        avoidRect: update.avoidRect,
        failed: true,
      },
    );
    expect(events.at(-1)).toMatchObject({ id: "cleared", phase: "end", failed: true });
    expect(events.at(-1)?.avoidRect).toBeUndefined();
  } finally {
    socket.destroy();
    await server.close();
  }
});

test("capture acknowledgement waits for hiding, and socket loss releases its operations", async () => {
  const events: CompanionOperation[] = [];
  let hidden!: () => void;
  const hide = new Promise<void>((resolve) => {
    hidden = resolve;
  });
  const server = await createCuaActivityServer(async (event) => {
    events.push(event);
    if (event.phase === "start") await hide;
  });
  const socket = createConnection(server.socketPath);
  let acknowledgement = "";
  socket.on("data", (chunk) => {
    acknowledgement += chunk.toString();
  });
  try {
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(
      JSON.stringify({
        token: server.token,
        id: "capture",
        action: "observe",
        phase: "start",
        capture: true,
      }) + "\n",
    );
    await Bun.sleep(20);
    expect(events).toHaveLength(1);
    expect(acknowledgement).toBe("");
    hidden();
    await Bun.sleep(20);
    expect(JSON.parse(acknowledgement)).toMatchObject({ id: "capture", phase: "start", ok: true });
    socket.destroy();
    await Bun.sleep(20);
    expect(events.at(-1)).toMatchObject({
      id: "capture",
      phase: "end",
      capture: true,
      failed: true,
    });
  } finally {
    hidden();
    socket.destroy();
    await server.close();
  }
});

test("unauthenticated clients cannot move or hide the character", async () => {
  const events: CompanionOperation[] = [];
  const server = await createCuaActivityServer((event) => {
    events.push(event);
  });
  const socket = createConnection(server.socketPath);
  socket.on("error", () => {});
  try {
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    socket.write(
      JSON.stringify({ token: "wrong", id: "x", action: "click", phase: "start", capture: false }) +
        "\n",
    );
    await closed;
    expect(events).toEqual([]);
  } finally {
    socket.destroy();
    await server.close();
  }
});

test("an authenticated proxy receives the gate on hello and every later change", async () => {
  const { InputGate } = await import("./input-gate.js");
  const gate = new InputGate();
  const counts: number[] = [];
  const server = await createCuaActivityServer({
    onOperation: () => {},
    gate,
    onConnections: (count) => counts.push(count),
  });
  const socket = createConnection(server.socketPath);
  const lines: any[] = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
  });
  await new Promise((resolve) => socket.once("connect", resolve));
  // Nothing is pushed before authentication.
  gate.stopAll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines).toEqual([]);
  socket.write(JSON.stringify({ token: server.token, type: "hello" }) + "\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines[0]).toEqual({ type: "gate", gate: gate.snapshot() });
  gate.resume();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines[1].gate.holdAll).toBeUndefined();
  expect(lines[1].gate.version).toBeGreaterThan(lines[0].gate.version);
  // A server's own hold is for good, whatever becomes of the gate.
  server.hold();
  gate.setUserActive(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lines.slice(2).map((line) => line.gate.holdAll)).toEqual(["user-stop", "user-stop"]);
  expect(gate.status().stopped).toBe(false);
  socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(counts).toEqual([1, 0]);
  await server.close();
});

test("only a proxy that said hello can report a stuck driver", async () => {
  let reports = 0;
  const server = await createCuaActivityServer({
    onOperation: () => {},
    onDriverStuck: () => void reports++,
  });
  const report = { token: server.token, type: "driverStuck" };
  const stranger = createConnection(server.socketPath);
  stranger.write(JSON.stringify(report) + "\n");
  await new Promise((resolve) => stranger.once("close", resolve));
  expect(reports).toBe(0);
  const proxy = createConnection(server.socketPath);
  proxy.write(JSON.stringify({ ...report, type: "hello" }) + "\n" + JSON.stringify(report) + "\n");
  const deadline = Date.now() + 2_000;
  while (!reports && Date.now() < deadline) await Bun.sleep(5);
  expect(reports).toBe(1);
  proxy.destroy();
  await server.close();
});

test("a wrong token on hello is disconnected without a gate", async () => {
  const server = await createCuaActivityServer(() => {});
  const socket = createConnection(server.socketPath);
  const received: string[] = [];
  socket.on("data", (chunk) => received.push(String(chunk)));
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(JSON.stringify({ token: "wrong", type: "hello" }) + "\n");
  await new Promise((resolve) => socket.once("close", resolve));
  expect(received).toEqual([]);
  await server.close();
});

test("window, process and control category are accepted only on a start", () => {
  const start = {
    id: "w1",
    action: "type",
    phase: "start",
    capture: false,
    pid: 42,
    window: { x: 0, y: 25, width: 1200, height: 800, title: "Inbox" },
    element: "text",
    appId: "chrome",
  };
  expect(parseCompanionOperation({ ...start, appId: "Not An Id!" })).not.toHaveProperty("appId");
  expect(parseCompanionOperation(start)).toEqual({
    id: "w1",
    action: "type",
    phase: "start",
    capture: false,
    pid: 42,
    window: { x: 0, y: 25, width: 1200, height: 800 },
    element: "text",
    appId: "chrome",
  });
  expect(
    parseCompanionOperation({ ...start, window: { x: 0, y: 0, width: -1, height: 2 } }),
  ).toBeNull();
  expect(parseCompanionOperation({ ...start, element: "secret label" })).not.toHaveProperty(
    "element",
  );
  expect(parseCompanionOperation({ ...start, pid: -1 })).not.toHaveProperty("pid");
  const update = parseCompanionOperation({
    ...start,
    phase: "update",
    target: { x: 1, y: 2 },
    targetSource: "native-cursor",
  });
  expect(update).not.toHaveProperty("window");
  expect(update).not.toHaveProperty("element");
  expect(update).not.toHaveProperty("pid");
});

test("start events carry window id, pixel source, batch size and hidden visibility only", () => {
  const start = {
    id: "p:1",
    action: "click",
    phase: "start",
    capture: false,
    target: { x: 1, y: 2 },
    targetSource: "pixel",
    windowId: 7,
    visibility: "hidden",
    batch: { total: 3 },
  };
  expect(parseCompanionOperation(start)).toMatchObject({
    targetSource: "pixel",
    windowId: 7,
    visibility: "hidden",
    batch: { total: 3 },
  });
  const ignored = parseCompanionOperation({
    ...start,
    windowId: -1,
    visibility: "visible",
    batch: { total: 99 },
  })!;
  expect([ignored.windowId, ignored.visibility, ignored.batch]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  // Only a dispatched drag can update a pixel target, in its observed window.
  expect(parseCompanionOperation({ ...start, phase: "update" })).toBeNull();
  const drop = { ...start, action: "drag", phase: "update" };
  expect(parseCompanionOperation(drop)).toBeNull();
  const window = { x: -100, y: 40, width: 800, height: 600 };
  expect(parseCompanionOperation({ ...drop, window, dragDurationMs: 10_001 })).toBeNull();
  expect(parseCompanionOperation({ ...start, window, dragDurationMs: 500 })).toBeNull();
  expect(parseCompanionOperation({ ...drop, window, dragDurationMs: 850 })).toMatchObject({
    dragDurationMs: 850,
    window,
    targetSource: "pixel",
  });
});

const step = {
  index: 0,
  action: "click",
  element: "button",
  target: { x: 130.25, y: -210 },
  targetSource: "element",
  avoidRect: { x: 100, y: 200, width: 60, height: 20 },
  ms: 330,
};

test("a batch start carries its steps, each reduced to gesture, place and pace", () => {
  const start = { id: "b", action: "click", phase: "start", capture: false };
  const steps = [
    { ...step, text: "private", clickVariant: "double" },
    { index: 2, action: "type", waitMs: 250, ms: 900, value: "private" },
    { index: 3, action: "scroll", scrollDirection: "down", ms: 300, clickVariant: "double" },
    {
      index: 4,
      action: "drag",
      target: { x: 1, y: 2 },
      drop: { x: 3, y: 4 },
      dropMs: 500,
      ms: 800,
    },
    { index: 5, action: "click", elsewhere: true, ms: 330 },
  ];
  const parsed = parseCompanionOperation({ ...start, steps, stepDelayMs: 300 });
  expect(parsed?.steps).toEqual([
    { ...step, clickVariant: "double" },
    { index: 2, action: "type", waitMs: 250, ms: 900 },
    { index: 3, action: "scroll", scrollDirection: "down", ms: 300 },
    {
      index: 4,
      action: "drag",
      target: { x: 1, y: 2 },
      drop: { x: 3, y: 4 },
      dropMs: 500,
      ms: 800,
    },
    { index: 5, action: "click", elsewhere: true, ms: 330 },
  ] as never);
  expect(parsed?.stepDelayMs).toBe(300);
  expect(parseCompanionOperation({ ...start, phase: "end", steps })?.steps).toBeUndefined();
  // A plan that cannot be read costs the show, never the connection's gate.
  for (const bad of [
    "steps",
    [],
    [{ ...step, action: "execute" }],
    [{ ...step, index: 64 }],
    [{ ...step, ms: -1 }],
    [{ ...step, ms: 60_001 }],
    [{ ...step, target: { x: Infinity, y: 0 } }],
    [{ ...step, avoidRect: { x: 0, y: 0, width: 0, height: 1 } }],
    [step, { ...step, index: 0 }],
    Array.from({ length: 65 }, (_, index) => ({ ...step, index })),
  ]) {
    const value = parseCompanionOperation({ ...start, steps: bad });
    expect(value).toMatchObject({ id: "b" });
    expect(value?.steps).toBeUndefined();
  }
});

test("a full batch crosses the channel, and its end says which step failed", async () => {
  const events: CompanionOperation[] = [];
  const server = await createCuaActivityServer((event) => {
    events.push(event);
  });
  const channel = new CuaActivityChannel(server.socketPath, server.token);
  try {
    const place = 12345.123456789;
    const steps = Array.from({ length: 64 }, (_, index) => ({
      ...step,
      index,
      clickVariant: "context" as const,
      target: { x: place, y: -place },
      avoidRect: { x: place, y: -place, width: place, height: place },
      waitMs: 250,
    }));
    const event = { id: "full", action: "click", capture: false, steps, stepDelayMs: 2_000 };
    expect(await channel.send({ ...event, phase: "start" } as never, 2_000)).toBe(true);
    expect(events[0]?.steps).toHaveLength(64);
    const end = { id: "full", action: "click", capture: false, phase: "end", failed: true };
    expect(await channel.send({ ...end, failedStep: 63 } as never, 2_000)).toBe(true);
    expect(events[1]).toMatchObject({ phase: "end", failed: true, failedStep: 63 });
    expect(parseCompanionOperation({ ...end, failedStep: 64 })?.failedStep).toBeUndefined();
  } finally {
    channel.close();
    await server.close();
  }
});

test("notices are bounded, need authentication and reach onNotice", async () => {
  expect(
    parseCompanionNotice({ kind: "window", pid: 1, windowId: 2, visibility: "moved" }),
  ).toEqual({ kind: "window", pid: 1, windowId: 2, visibility: "moved" });
  expect(parseCompanionNotice({ kind: "window", pid: 1, visibility: "hidden" })).toBeNull();
  expect(parseCompanionNotice({ kind: "execute" })).toBeNull();
  expect(parseCompanionNotice({ kind: "refused", reason: "made-up", title: "x" })).toEqual({
    kind: "refused",
  });
  const notices: CompanionNotice[] = [];
  const server = await createCuaActivityServer({
    onOperation: () => {},
    onNotice: (notice) => notices.push(notice),
  });
  const send = async (lines: unknown[]) => {
    const socket = createConnection(server.socketPath);
    await new Promise((resolve) => socket.once("connect", resolve));
    for (const line of lines) socket.write(JSON.stringify(line) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 30));
    socket.destroy();
  };
  const held = { kind: "held", pid: 4, windowId: 5 };
  // Not authenticated by hello yet: dropped with the connection.
  await send([{ token: server.token, type: "notice", notice: held }]);
  expect(notices).toEqual([]);
  await send([
    { token: server.token, type: "hello" },
    { token: server.token, type: "notice", notice: held },
  ]);
  expect(notices).toEqual([held as CompanionNotice]);
  await server.close();
});
