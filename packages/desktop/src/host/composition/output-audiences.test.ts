import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { OutputAudienceConnections } from "../../main/output-audience-connections.js";
import type { OutputPublication } from "../../main/desktop-host/stored-output.js";
import type { OutputAudiences, MobileOutput } from "../../shared/output-audiences.js";
import { routeAudienceOutput } from "./output-audiences.js";

test("Host selects only the bound Mimi session and authenticated mobile outputs", () => {
  const bindings: OutputAudiences = {
    viewers: ["tab"],
    mimiSessionId: "pet",
    windows: [{ id: 3, revision: 2 }],
  };
  const envelope = {
    sessionId: "pet",
    epoch: "v1",
    seq: 4,
    event: { type: "text_delta", text: "visible" },
  };
  const frames: OutputPublication[] = [
    { origin: "worker", envelope, line: "worker" },
    { origin: "external", envelope: { ...envelope, sessionId: "elsewhere" } },
    {
      origin: "owned",
      envelope: {
        ...envelope,
        sessionId: "owned",
        event: { text: "private body", outputCursor: "cursor" },
      },
    },
    // No Desktop window shows this Session (Mimi, background runs): phones still follow it.
    { origin: "owned", envelope: { ...envelope, sessionId: "windowless" } },
    { origin: "worker", envelope: { sessionId: "other", event: {} }, line: "raw" },
  ];
  expect(routeAudienceOutput(frames, bindings)).toEqual([
    { target: "mimi", id: 3, revision: 2, envelope },
    {
      target: "mobile",
      viewers: ["tab"],
      output: { type: "raw", line: "worker" },
    },
    {
      target: "mobile",
      viewers: ["tab"],
      output: {
        type: "owned",
        sessionId: "owned",
        epoch: "v1",
        seq: 4,
        outputCursor: "cursor",
      },
    },
    {
      target: "mobile",
      viewers: ["tab"],
      output: { type: "owned", sessionId: "windowless", epoch: "v1", seq: 4 },
    },
    { target: "mobile", viewers: ["tab"], output: { type: "raw", line: "raw" } },
  ]);
  expect(routeAudienceOutput(frames, { windows: [] })).toEqual([]);
});

test("queued deliveries cannot reach a replacement document or reconnected phone", () => {
  let bindings: OutputAudiences = { windows: [] };
  const receiver = new OutputAudienceConnections((s) => {
    bindings = s;
  });
  const sent: unknown[] = [],
    mobile: MobileOutput[] = [];
  const frame = () => ({
    isDestroyed: () => false,
    send: (channel: string, value: unknown) => sent.push([channel, value]),
  });
  const contents = Object.assign(new EventEmitter(), { id: 3, mainFrame: frame() });
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: contents,
  });
  let trusted = true;
  receiver.setMobileSink((output) => mobile.push(output));
  receiver.attach(window as unknown as BrowserWindow, () => trusted);
  receiver.setViewers(["old-tab"]);
  receiver.setMimiSession("mimi");
  const envelope = { sessionId: "mimi", seq: 4, epoch: "e", event: { outputCursor: "c" } };
  const route = () => routeAudienceOutput([{ origin: "owned", envelope }], bindings);
  const old = route();
  receiver.deliver(old);
  expect(sent).toHaveLength(1);
  expect(mobile).toHaveLength(1);
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  contents.mainFrame = frame();
  contents.emit("did-finish-load");
  receiver.setViewers(["new-tab"]);
  receiver.deliver(old);
  expect(sent).toHaveLength(1);
  expect(mobile).toHaveLength(1);
  const changed = route();
  trusted = false;
  receiver.setViewers([]);
  receiver.deliver(changed);
  expect(sent).toHaveLength(1);
  expect(mobile).toHaveLength(1);
  window.emit("closed");
  expect(bindings.windows).toEqual([]);
});

test("published output reaches only the selected paired socket, including a second tab on the same phone", async () => {
  const { RemoteHostManager, TrustedDeviceStore } =
    await import("@cjhyy/code-shell-server/mobile-remote");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "host-viewer-delivery-"));
  const devices = new TrustedDeviceStore(join(root, "devices.json"));
  const remote = new RemoteHostManager({ devices });
  const sockets: WebSocket[] = [];
  let bindings: OutputAudiences = { windows: [] };
  const native = new OutputAudienceConnections((next) => {
    bindings = next;
  });
  native.setMobileSink((output, viewers) => {
    if (output.type === "raw") remote.sendRawToViewers(viewers, output.line);
  });
  remote.on("viewers-changed", () => native.setViewers(remote.onlineViewerIds()));
  try {
    const started = await remote.start({ host: "127.0.0.1", port: 0 });
    const pair = remote.createPairingUrl();
    async function connect(event: unknown) {
      const socket = new WebSocket(started.url.replace(/^http/, "ws") + "/ws");
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("fixture socket failed"));
      });
      const opened = new Promise<Record<string, any>>((resolve) => {
        socket.onmessage = ({ data }) => resolve(JSON.parse(String(data)));
      });
      socket.send(JSON.stringify(event));
      const reply = await opened;
      const received: string[] = [];
      const barrier = Promise.withResolvers<void>();
      socket.onmessage = ({ data }) => {
        const value = JSON.parse(String(data));
        if (value.marker) barrier.resolve();
        else received.push(String(data));
      };
      return { reply, received, barrier: barrier.promise };
    }
    const a = await connect({
      type: "pair.complete",
      name: "Phone",
      token: pair.token,
      secretHash: "fixture-secret",
    });
    expect(a.reply.type).toBe("pair.ok");
    const envelope = {
      sessionId: "s",
      seq: 3,
      epoch: "one",
      event: { type: "text_delta", text: "first tab" },
    };
    const notification = {
      jsonrpc: "2.0",
      method: "agent/streamEvent",
      params: { sessionId: envelope.sessionId, event: envelope.event },
    };
    const queued = routeAudienceOutput(
      [{ origin: "worker", line: JSON.stringify(notification), envelope }],
      bindings,
    );
    const b = await connect({
      type: "auth.device",
      deviceId: a.reply.device.id,
      secretHash: "fixture-secret",
    });
    expect(b.reply.type).toBe("auth.ok");
    expect(remote.onlineViewerIds()).toHaveLength(2);
    native.deliver(queued);
    remote.sendRawToViewers(new Set(remote.onlineViewerIds()), JSON.stringify({ marker: true }));
    await Promise.all([a.barrier, b.barrier]);
    expect(a.received.map((value) => JSON.parse(value))).toEqual([notification]);
    expect(b.received).toEqual([]);
  } finally {
    for (const socket of sockets) socket.close();
    await remote.stop();
    await rm(root, { recursive: true, force: true });
  }
});
