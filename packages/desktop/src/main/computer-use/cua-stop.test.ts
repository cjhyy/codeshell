import { afterEach, expect, test } from "bun:test";
import { computerUseRig, until, type DriverDouble } from "./cua-driver-double.fixture.js";

type Rig = Awaited<ReturnType<typeof computerUseRig>>;
type Client = Awaited<ReturnType<Rig["connect"]>>;

const rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});
async function start(double?: DriverDouble, limits?: object) {
  const rig = await computerUseRig(double, limits);
  rigs.push(rig);
  return rig;
}

const WINDOW = { pid: 7, window_id: 1 };
const TWELVE = { ...WINDOW, steps: Array.from({ length: 12 }, (_, x) => ({ click: { x, y: 1 } })) };

type Stop = (rig: Rig, client: Client, id: number) => void;
const stops: Array<[string, Stop, string | undefined]> = [
  ["the stop key", (rig) => rig.control.stopInput("shortcut"), "user-stop"],
  [
    "stopping the Session",
    (rig) => {
      rig.grants.cancel("a");
      rig.control.gate.cancelSession("a");
    },
    "session-cancelled",
  ],
  [
    "taking the application's permission back",
    (rig) => {
      rig.allowed.clear();
      rig.grants.revoke("com.apple.terminal");
    },
    "permission-withdrawn",
  ],
  ["the caller's cancellation", (_rig, client, id) => client.cancel(id), undefined],
];
test.each(stops)(
  "%s ends a batch at the step it is in",
  async (_name, stop, reason) => {
    const rig = await start({
      stepMs: 300,
      apps: { 7: "com.apple.Terminal" },
      allowed: ["com.apple.terminal"],
    });
    const client = await rig.connect();
    const id = client.start("run_steps", TWELVE);
    await until(() => rig.did("step").length === 2, "the second step");
    stop(rig, client, id);
    await Bun.sleep(1_500);
    const done = rig.did("step").length;
    expect(done).toBeLessThanOrEqual(3);

    const answer = client.messages.find((message) => message.id === id);
    if (reason) {
      expect(answer?.result?.isError).toBe(true);
      expect(answer?.result?.structuredContent).toMatchObject({
        code: "computer_call_interrupted",
        reason,
      });
      expect(answer?.result?.content?.[0]?.text).toContain("outcome is unknown");
    } else expect(answer).toBeUndefined();

    // The connection takes the next call, and no step of the batch is sent again.
    rig.control.resumeInput("settings");
    rig.control.gate.clearSession("a");
    rig.grants.begin("a");
    const next = await client.call("click", { pid: 8, window_id: 2, x: 99 });
    expect(next.result).toMatchObject({ content: [{ text: "click done" }] });
    expect(rig.did("click")).toEqual([99]);
    expect(rig.did("step")).toHaveLength(done);
  },
  30_000,
);

test.each(stops)(
  "%s ends the wait for the window of an application that was launched",
  async (_name, stop, reason) => {
    // No application has this identifier, so macOS finds nothing to open.
    const app = "invalid.codeshell.test.none";
    const rig = await start({
      apps: { [app]: "com.apple.Terminal" },
      allowed: ["com.apple.terminal"],
    });
    const client = await rig.connect();
    const id = client.start("launch_app", { bundle_id: app });
    await until(() => rig.did("sought").length, "a look for the window");
    const stopped = performance.now();
    stop(rig, client, id);
    if (reason) {
      const { result } = await client.answer(id);
      expect(result).toMatchObject({ content: [{ text: "launch_app done" }] });
    } else await client.call("list_windows", {}, "b");
    // Left alone it takes twice as long, and then says that there is no window.
    expect(performance.now() - stopped).toBeLessThan(2_300);
    expect(client.messages.some((message) => message.id === id)).toBe(!!reason);
    // The driver was done with it, so its connection stays as it is.
    await Bun.sleep(700);
    expect(rig.did("connection")).toHaveLength(1);
  },
  30_000,
);

test("turning computer use off ends a batch at the step it is in, and nothing follows", async () => {
  const rig = await start({ stepMs: 300 });
  const client = await rig.connect();
  const id = client.start("run_steps", TWELVE);
  await until(() => rig.did("step").length === 2, "the second step");
  rig.control.turnOff();
  expect((await client.answer(id)).result?.structuredContent?.reason).toBe("user-stop");
  expect(rig.did("step").length).toBeLessThanOrEqual(3);
  // The built-in browser shares the gate, and works on.
  expect(rig.control.gate.status().stopped).toBe(false);
  rig.control.stopInput("shortcut");
  rig.control.resumeInput("settings");
  const next = await client.call("click", { pid: 8, window_id: 2, x: 1 });
  expect(next.result?.structuredContent?.reason).toBe("user-stop");
  expect(rig.did("click")).toEqual([]);
}, 30_000);

test("an action that goes on is ended with the driver, and another caller hears that its own was cut off", async () => {
  const rig = await start({ charMs: 100, clickMs: 25_000 });
  const typist = await rig.connect();
  const clicker = await rig.connect();
  const typing = typist.start("type_text", { ...WINDOW, text: "x".repeat(200) });
  const click = clicker.start("click", { pid: 8, window_id: 2, x: 1 }, "b");
  await until(() => rig.did("typed").length > 2 && rig.did("click").length, "both actions");
  rig.grants.cancel("a");
  rig.control.gate.cancelSession("a");
  expect((await typist.answer(typing)).result?.structuredContent?.reason).toBe("session-cancelled");
  const typed = rig.did("typed").length;
  expect(typed).toBeLessThan(100);

  const cut = (await clicker.answer(click)).result;
  expect(cut?.structuredContent?.reason).toBe("connection-lost");
  expect(cut?.content?.[0]?.text).toContain("outcome is unknown");
  rig.grants.begin("a");
  rig.control.gate.clearSession("a");
  for (const [client, session] of [
    [typist, "a"],
    [clicker, "b"],
  ] as const)
    expect((await client.call("list_windows", {}, session)).result?.isError).toBeUndefined();
  expect(rig.did("typed")).toHaveLength(typed);
  expect(rig.did("click")).toEqual([1]);
  expect(rig.did("daemon")).toHaveLength(2);
}, 40_000);

test("the user hears that input has stopped only once it has", async () => {
  const rig = await start({ stepMs: 2_500 });
  const client = await rig.connect();
  client.start("run_steps", TWELVE);
  await until(() => rig.did("step").length === 1, "the first step");
  rig.control.stopInput("shortcut");
  await until(() => rig.told.length, "a word to the user");
  expect(rig.told).toEqual(["stopping"]);
  await until(() => rig.told.length > 1, "the second word");
  expect(rig.told).toEqual(["stopping", "stopped"]);
  const done = rig.did("step").length;
  await Bun.sleep(3_000);
  expect(rig.did("step")).toHaveLength(done);

  // With nothing under way there is nothing to wait for.
  rig.control.resumeInput("settings");
  rig.control.stopInput("shortcut");
  expect(rig.told.slice(2)).toEqual(["stopped"]);
}, 40_000);
