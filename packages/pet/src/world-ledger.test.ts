import { describe, expect, test } from "bun:test";
import { mimiWorldLedgerProviders, MIMI_LEDGER_LISTS } from "./world-ledger.js";
import { mimiSourceLedgerProvider } from "./world-source.js";

const mimi = { session: { id: "pet-1", kind: "pet", profileId: "pet", isSubAgent: false } };
const run = (ledgerContext: unknown, session = mimi.session) =>
  Promise.all(
    mimiWorldLedgerProviders().map((provider) =>
      provider({
        cwd: "/x",
        preset: {} as never,
        workspace: {} as never,
        session,
        runParams: { ledgerContext },
      }),
    ),
  );

describe("Mimi world ledger providers", () => {
  test("turns each durable list into its own section with one entry per item", async () => {
    const sections = await run(
      JSON.stringify({
        workspaces: [
          { id: "w1", name: "Alpha" },
          { id: "w2", name: "Beta" },
        ],
        sessions: [{ sessionId: "s1", title: "Login" }],
        followUps: [],
      }),
    );
    const byKey = Object.fromEntries(
      sections.filter(Boolean).map((section) => [(section as { key: string }).key, section]),
    );
    expect(Object.keys(byKey)).toEqual(["mimi-workspaces", "mimi-sessions", "mimi-follow-ups"]);
    expect(byKey["mimi-workspaces"]).toMatchObject({
      header: expect.stringContaining("[workspaces]"),
      items: [
        { id: "w1", text: '{"id":"w1","name":"Alpha"}' },
        { id: "w2", text: '{"id":"w2","name":"Beta"}' },
      ],
    });
    expect(byKey["mimi-sessions"]).toMatchObject({ items: [{ id: "s1" }] });
    expect(byKey["mimi-follow-ups"]).toMatchObject({ items: [], footer: "(none)" });
  });

  test("a list missing from the sent lists produces no section; other Sessions get nothing", async () => {
    expect((await run({ workspaces: [] })).filter(Boolean)).toEqual([
      { key: "mimi-workspaces", header: expect.any(String), items: [], footer: "(none)" },
    ]);
    const work = { id: "s-1", kind: "work", profileId: "general", isSubAgent: false };
    expect((await run(JSON.stringify({ workspaces: [] }), work)).filter(Boolean)).toHaveLength(0);
    expect(MIMI_LEDGER_LISTS).toContain("reusableSessions");
  });

  test("a Mimi turn without usable lists keeps every list as last told", async () => {
    const unchanged = MIMI_LEDGER_LISTS.map(() => ({
      key: expect.stringMatching(/^mimi-[a-z-]+$/),
      unchanged: true,
    }));
    expect(await run(undefined)).toEqual(unchanged);
    expect(await run("not json")).toEqual(unchanged);
    expect((await run(undefined))[1]).toEqual({ key: "mimi-reusable-sessions", unchanged: true });
    const work = { id: "s-1", kind: "work", profileId: "general", isSubAgent: false };
    expect((await run(undefined, work)).filter(Boolean)).toHaveLength(0);
  });

  test("the phone app is its own named source, never an IM route", async () => {
    const source = (currentMessageSource: unknown) =>
      mimiSourceLedgerProvider({
        cwd: "/x",
        preset: {} as never,
        workspace: {} as never,
        session: mimi.session,
        runParams: { runtimeContext: JSON.stringify({ currentMessageSource }) },
      }) as { text: string } | undefined;
    const phone = source({ kind: "mobile-app", channel: "mobile" })?.text ?? "";
    expect(phone).toContain('"currentMessageSource":{"kind":"mobile-app","channel":"mobile"}');
    expect(phone).not.toContain("GatewayReply");
    expect(source({ kind: "invented", channel: "mobile" })?.text).toContain('"kind":"unspecified"');
  });
});

test("a scan advances one clock without losing per-session timestamps or changing the host rows", async () => {
  const sessions = Array.from({ length: 25 }, (_, i) => ({
    agentSessionId: "agent-" + i,
    title: "result " + i,
    observedAt: i === 3 ? 10 : 20,
    runState: "idle",
  }));
  const get = async (rows: typeof sessions) => {
    const sections = await run({ sessions: rows });
    return (
      sections.find((s) => s && typeof s !== "string" && s.key === "mimi-sessions") as {
        items: { id: string; text: string }[];
      }
    ).items;
  };
  const first = await get(sessions);
  const second = await get(
    sessions.map((s) => ({ ...s, observedAt: s.observedAt === 10 ? 10 : 30 })),
  );
  expect(first).toHaveLength(26);
  expect(first[0]?.text).toBe('{"defaultObservedAt":20}');
  expect(second[0]?.text).toBe('{"defaultObservedAt":30}');
  expect(second.slice(1)).toEqual(first.slice(1));
  expect(JSON.parse(second[4]!.text).observedAt).toBe(10);
  expect(second[1]?.id).toBe("agent-0");
  expect(sessions[0]?.observedAt).toBe(20);
});

test("task inbox membership is keyed by taskKey, and preserves incomplete sources and unknown fields", async () => {
  const tasks = [
    { taskKey: "A", status: "blocked", title: "</context-section>" },
    { taskKey: "B", status: "done" },
  ];
  const metadata = {
    version: 1,
    total: 5,
    truncated: true,
    staleSources: ["work"],
    futureFlag: true,
  };
  const first = (await run({ taskInbox: { ...metadata, tasks } })).filter(Boolean)[0];
  expect(first).toMatchObject({
    key: "mimi-task-inbox",
    items: [
      { id: "inbox", text: JSON.stringify({ inbox: metadata }) },
      { id: "A" },
      { id: "B", text: JSON.stringify(tasks[1]) },
    ],
  });
  expect(JSON.stringify(first)).not.toContain("</context-section>");
  const duplicate = (await run({ taskInbox: { ...metadata, tasks: [tasks[1], tasks[1]] } })).filter(
    Boolean,
  )[0];
  expect(duplicate).toMatchObject({ text: expect.stringContaining('"tasks":[') });
  expect(duplicate).not.toHaveProperty("items");
});
