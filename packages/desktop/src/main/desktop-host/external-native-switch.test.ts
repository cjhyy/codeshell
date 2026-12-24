import { expect, test } from "bun:test";
import { SessionCommandQueue } from "@cjhyy/code-shell-host/session-v2";
import { externalRuntimeWorkbench } from "../../host/composition/external-runtime-workbench.js";
import type { SessionV2Storage } from "./session-v2-methods.js";
import { hello, historyPorts, result } from "./session-history-ports.fixture.js";

// Synthetic placeholder data only. Leaving Codex or Claude Code for a native
// model: the window asks Main to stop the runtime and may send at once.
const submit = "session-v2/sessions/submitInput";
const { fixture, storage } = historyPorts();

async function host() {
  const f = await fixture();
  const { db } = storage();
  const source: SessionV2Storage = {
    ...f.adapter,
    inputReservation: (...args) => db.request("session-v2/inputReservation", args),
    inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
    rejectInput: (...args) => db.request("session-v2/rejectInput", args),
  };
  const { sessionId } = f.address;
  const steps: string[] = [];
  const commands = new SessionCommandQueue();
  const released = Promise.withResolvers<void>();
  const external = externalRuntimeWorkbench(
    async () => undefined,
    async (method) => {
      steps.push(method);
      await released.promise;
      steps.push("released");
    },
    commands,
  );
  const { server, desktop } = f.endpoints(
    source,
    true,
    false,
    async (channel, _params, ctx) => {
      steps.push("dispatch " + channel);
      ctx.assertCurrent();
      ctx.progress!.handedOff();
      return { reason: "image_error", text: "refused by the fixture", turnCount: 0 };
    },
    commands,
  );
  result(await desktop("initialize", hello));
  server.setOwner(sessionId, 1);
  return {
    server,
    sessionId,
    steps,
    stop: () =>
      external.get("external/stop")!.run(
        server.captureOperation(
          {
            webContentsId: 1,
            frameGeneration: 1,
            frameToken: "fixture",
            windowKind: "workbench",
          },
          sessionId,
        ),
        { sessionId },
      ),
    release: () => {
      server.setOwner(sessionId, null, true);
      released.resolve();
    },
    send: (channel: "native" | "work" | "external", input: Record<string, unknown>) =>
      desktop(submit, {
        ...f.scope,
        operationId: "op",
        inputId: "op",
        channel,
        input,
      }),
  };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test.each(["native", "work"] as const)(
  "a %s input sent while its own runtime is leaving waits for the release and runs once",
  async (channel) => {
    const h = await host();
    const stopping = h.stop();
    const sent = h.send(channel, { task: "hi" });
    await tick();
    expect(h.steps).toEqual(["external/stop"]);
    h.release();
    await stopping;
    expect(result(await sent)).toMatchObject({ receipt: { status: "rejected" } });
    expect(h.steps).toEqual(["external/stop", "released", "dispatch native"]);
  },
);

test("another window taking the Session, or a turn for the leaving runtime, is still refused", async () => {
  const other = await host();
  const stopping = other.stop();
  const taken = other.send("native", { task: "hi" });
  await tick();
  other.server.setOwner(other.sessionId, 2);
  other.release();
  await stopping;
  expect(await taken).toMatchObject({ error: { code: -32010 } });

  const external = await host();
  const leaving = external.stop();
  const late = external.send("external", { text: "hi" });
  await tick();
  external.release();
  await leaving;
  expect(await late).toMatchObject({
    error: { code: -32010, data: { reason: "external_released" } },
  });
  for (const h of [other, external])
    expect(h.steps.filter((step) => step.startsWith("dispatch"))).toEqual([]);
});
