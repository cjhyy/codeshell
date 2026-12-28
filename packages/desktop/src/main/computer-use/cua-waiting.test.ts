import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { computerUseRig, until, type DriverDouble } from "./cua-driver-double.fixture.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function start(double?: DriverDouble, limits?: object) {
  const rig = await computerUseRig(double, limits);
  cleanups.push(rig.close);
  return rig;
}

const WINDOW = { pid: 7, window_id: 1 };
const OTHER = { pid: 8, window_id: 2 };

test.each([
  ["never comes", "silent", "timed-out"],
  ["cannot be read", "huge", "unreadable-answer"],
] as const)(
  "an answer that %s ends its own call and no other",
  async (_name, fault, reason) => {
    const rig = await start({ [fault]: ["click", "get_window_state"] }, { callMs: 1_000 });
    const client = await rig.connect();
    const input = client.start("click", { ...WINDOW, x: 1 });
    const next = client.start("click", { ...OTHER, x: 2 }, "b");
    const read = client.start("get_window_state", WINDOW);
    const last = client.start("click", { ...WINDOW, x: 3 });

    const lost = (await client.answer(input)).result;
    expect(lost?.isError).toBe(true);
    expect(lost?.structuredContent?.reason).toBe(reason);
    expect(lost?.content?.[0]?.text).toContain("outcome is unknown");
    expect((await client.answer(next)).result?.content?.[0]?.text).toBe("click done");
    // A read changes nothing, so there is no outcome to look up.
    const unread = (await client.answer(read)).result;
    expect(unread?.structuredContent?.reason).toBe(reason);
    expect(unread?.content?.[0]?.text).not.toContain("outcome is unknown");
    expect((await client.answer(last)).result?.content?.[0]?.text).toBe("click done");
    expect(rig.did("click")).toEqual(fault === "huge" ? [1, 2, 3] : [2, 3]);
  },
  40_000,
);

test("a call that waits for the user holds back only its own Session's input", async () => {
  const rig = await start({ front: WINDOW });
  const client = await rig.connect();
  rig.control.gate.setUserActive(true);
  const held = client.start("click", { ...WINDOW, x: 1 });
  const behind = client.start("click", { ...OTHER, x: 2 });
  await client.call("list_windows", {}, "b");
  await client.call("click", { pid: 9, window_id: 3, x: 3 }, "b");
  await client.call("get_window_state", WINDOW);
  expect(rig.did("click")).toEqual([3]);
  rig.control.gate.setUserActive(false);
  await client.answer(held);
  await client.answer(behind);
  expect(rig.did("click")).toEqual([3, 1, 2]);
}, 40_000);

test("a call its caller gave up on while it waits for the user never runs", async () => {
  const rig = await start({ front: WINDOW });
  const client = await rig.connect();
  rig.control.gate.setUserActive(true);
  const held = client.start("click", { ...WINDOW, x: 1 });
  await client.call("list_windows", {}, "b");
  client.cancel(held);
  await client.call("click", { ...OTHER, x: 2 });
  rig.control.gate.setUserActive(false);
  await client.call("click", { ...WINDOW, x: 3 });
  expect(rig.did("click")).toEqual([2, 3]);
  expect(client.messages.some((message) => message.id === held)).toBe(false);
}, 40_000);

test("waiting for the user and then acting may outlast the caller's patience, and still happens once", async () => {
  // An MCP client gives a call up after 60 s without news. Here everything takes 1/30 of its time.
  const rig = await start({ front: WINDOW, clickMs: 850 }, { progressMs: 150 });
  const { command, args, env } = rig.host.mcpDeclaration();
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command,
      args,
      env: { ...(process.env as Record<string, string>), ...env, LIMITS: rig.limits },
      stderr: "ignore",
    }),
  );
  cleanups.push(() => client.close());
  rig.control.gate.setUserActive(true);
  setTimeout(() => rig.control.gate.setUserActive(false), 1_500);
  const click = () =>
    client.callTool(
      {
        name: "click",
        arguments: { ...WINDOW, x: 1 },
        _meta: { "codeshell/sessionIds": ["a"] },
      },
      undefined,
      { timeout: 2_000, resetTimeoutOnProgress: true, onprogress: () => {} },
    );
  const answer = await click().catch(click);
  expect(answer.content).toMatchObject([{ text: "click done" }]);
  expect(rig.did("click")).toEqual([1]);
}, 40_000);

test("a caller hears of its call while others are before it", async () => {
  const rig = await start({ clickMs: 1_000 }, { progressMs: 100 });
  const client = await rig.connect();
  client.start("click", { ...WINDOW, x: 1 });
  const queued = client.start("click", { ...OTHER, x: 2 }, "b");
  const news = () =>
    client.messages.filter(({ params }) => params?.progressToken === queued).length;
  await until(() => news() > 2 && rig.did("click").length === 1, "news of the queued call");
  await client.answer(queued);
  // Nothing more about a call that is over.
  const heard = news();
  await Bun.sleep(400);
  expect(news()).toBe(heard);
}, 40_000);
