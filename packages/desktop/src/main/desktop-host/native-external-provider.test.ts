import { expect, test } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { nodePrivatePort, PrivateHostPeer } from "../../host/native-peer.js";
import { ExternalProviderPorts, externalProviderFactories } from "./native-external-provider.js";

test("provider loss rejects the outstanding turn and retires its scoped MCP bridge once", async () => {
  const { port1, port2 } = new MessageChannel();
  const hosted = new PrivateHostPeer(nodePrivatePort(port2), async (method, input) => {
    if (method === "configure") return;
    if (method === "turn") {
      const { id } = input as { id: number };
      await hosted.call("frames", {
        generation: id,
        identity: { runtimeSessionId: "fixture" },
        frames: [{ type: "event", value: { type: "text", text: "observed" } }],
      });
      return { runtimeSessionId: "fixture" };
    }
    throw Error("Unexpected provider request");
  });
  let lost = 0;
  const frames: unknown[] = [];
  const ports = new ExternalProviderPorts();
  const session = await externalProviderFactories(() => ports.bind(nodePrivatePort(port1))).claude(
    {
      cwd: ".",
      businessSessionId: "fixture",
      bridge: {
        url: "http://127.0.0.1:1/mcp",
        token: "synthetic",
        tokenEnvVar: "FIXTURE_TOKEN",
        close: async () => {},
      },
      exposedToolNames: [],
    },
    {},
    () => {
      lost++;
    },
  );
  const { done } = await session.send("synthetic", (event) => frames.push(event));
  ports.disconnect();
  hosted.close();
  await expect(done).rejects.toThrow("disconnected");
  expect(frames).toEqual([{ type: "text", text: "observed" }]);
  expect(session.runtimeSessionId).toBe("fixture");
  await session.close();
  expect(lost).toBe(1);
});

test("Codex choices reach only the active turn through the Desktop Host port", async () => {
  const { port1, port2 } = new MessageChannel();
  const choices: unknown[] = [];
  const hosted = new PrivateHostPeer(nodePrivatePort(port2), (method, input) => {
    if (method === "configure" || method === "close") return;
    if (method === "turn") return { accepted: true, turnId: "test-turn" };
    if (method === "steer") {
      choices.push(input);
      return;
    }
    throw Error("Unexpected provider request");
  });
  const session = await externalProviderFactories(() => nodePrivatePort(port1)).codex(
    { cwd: ".", businessSessionId: "fixture" },
    {},
    () => {},
  );
  try {
    const { done } = await session.send("question");
    await session.steer!("同意");
    expect(choices).toEqual([{ id: 1, text: "同意" }]);
    await hosted.call("done", { id: 1, identity: {} });
    await done;
    await expect(session.steer!("不同意")).rejects.toThrow("No active external provider turn");
    expect(choices).toHaveLength(1);
  } finally {
    await session.close();
    hosted.close();
  }
});
