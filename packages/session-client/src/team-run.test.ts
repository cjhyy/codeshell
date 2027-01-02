import { expect, test } from "bun:test";
import type { SessionDirectoryEntry, TeamRunView } from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, TeamRunWatch, type Receiver, type SessionTransport } from "./index.js";

const lead: SessionDirectoryEntry = {
  hostId: "h",
  sessionId: "lead",
  projectId: "p",
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title: "Release",
  titleSource: "custom",
  createdAt: 0,
  lastActivityAt: 1,
  runState: "idle",
  settings: {},
  effective: {},
  pendingQuestions: 0,
  pendingApprovals: 0,
  team: { role: "lead", id: "team.a" },
};
const member = { ...lead, sessionId: "member", team: { role: "member" as const, id: "team.a" } };
const view = (version: number, fields: Partial<TeamRunView> = {}): TeamRunView => ({
  version,
  round: 1,
  phase: "working",
  members: [{ profileName: "web", state: "running" }],
  orders: [],
  ...fields,
});
const refusal = (code: number) => Object.assign(Error("refused"), { code });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A Host with one team. `answer` is what the next read of its record gives. */
async function setup({ push = true } = {}) {
  const reads: { before?: string }[] = [];
  const timers = new Set<() => void>();
  let receiver!: Receiver;
  let n = 0;
  const host = {
    answer: (() => view(1)) as () => unknown,
    sessions: [lead] as SessionDirectoryEntry[],
  };
  const reply: Record<string, (params: any) => unknown> = {
    initialize: () => ({
      hostId: "h",
      sessionVersion: 3,
      capabilities: {
        methods: ["list", "subscribeDirectory", "unsubscribeDirectory"].map(
          (name) => "session-v2/sessions/" + name,
        ),
        push,
        maxTurnsPage: 100,
        maxItemsPage: 200,
      },
    }),
    "session-v2/sessions/list": ({ projectId }) => ({
      hostId: "h",
      projectId,
      directoryVersion: 1,
      sessions: host.sessions,
    }),
    "session-v2/sessions/subscribeDirectory": () => {
      n = 0;
      return { subscriptionId: "sub", epoch: "e", directoryVersion: 1 };
    },
    "session-v2/sessions/unsubscribeDirectory": () => ({}),
    "session-v2/sessions/bots": async (params) => {
      reads.push(params);
      const base = { kind: "run", hostId: "h", projectId: "p", sessionId: "lead" };
      return { ...base, teamId: "team.a", run: await host.answer() };
    },
  };
  const wire = (): SessionTransport => ({
    request: async (method, params) => reply[method]!(params) as never,
    listen(next) {
      receiver = next;
      return () => {};
    },
  });
  const client = new SessionClient({
    profile: "mobile",
    clock: {
      schedule(_ms, run) {
        timers.add(run);
        return () => void timers.delete(run);
      },
    },
  });
  await client.connect(wire(), "device");
  const directory = await client.directory(["p"]);
  const notice = async (method: string, fields: object) => {
    const params = { subscriptionId: "sub", n: ++n, directoryVersion: 1 + n, ...fields };
    receiver.notice({ method: "session-v2/session/" + method, params } as never);
    await settle();
  };
  return {
    ...{ client, host, reads, directory },
    upsert: (session: SessionDirectoryEntry) => notice("upserted", { session }),
    remove: (sessionId: string) => notice("removed", { hostId: "h", sessionId }),
    reconnect: () => client.connect(wire(), "device"),
    async fire() {
      for (const run of [...timers]) if (timers.delete(run)) run();
      await settle();
    },
  };
}

test("one read is bound to its Host, project and team", async () => {
  const { client, host, reads } = await setup();
  expect(client.knownTeamRun(lead)).toBeUndefined();
  expect(await client.teamRun(lead)).toEqual(view(1));
  expect(client.knownTeamRun(lead)).toEqual(view(1));
  for (const wrong of [{ hostId: "x" }, { team: member.team }, { archivedAt: 1 }])
    await expect(client.teamRun({ ...lead, ...wrong })).rejects.toThrow("Invalid team");
  expect(reads).toHaveLength(1);
  await expect(client.teamRun({ ...lead, team: { role: "lead", id: "team.b" } })).rejects.toThrow(
    "Wrong team",
  );
  host.answer = () => view(1, { round: 2 });
  await client.teamRun(lead, "m9");
  expect(reads.at(-1)).toMatchObject({ kind: "run", before: "m9" });
  // An older page is not the current state.
  expect(client.knownTeamRun(lead)).toEqual(view(1));
  let release!: (run: TeamRunView) => void;
  host.answer = () => new Promise((resolve) => (release = resolve));
  const late = client.teamRun(lead);
  client.revoke("lead");
  release(view(2));
  await expect(late).rejects.toThrow();
  expect(client.knownTeamRun(lead)).toBeUndefined();
});

test("a Host without the record, or from before it, reads as null", async () => {
  for (const code of [-32601, -32602]) {
    const { client, host } = await setup();
    host.answer = () => {
      throw refusal(code);
    };
    expect(await client.teamRun(lead)).toBeNull();
    await expect(client.teamRun(lead, "m1")).rejects.toMatchObject({ code });
    host.answer = () => null;
    expect(await client.teamRun(lead)).toBeNull();
    // This Host knows the request, so the same code is a failure now.
    host.answer = () => {
      throw refusal(code);
    };
    await expect(client.teamRun(lead)).rejects.toMatchObject({ code });
  }
});

test("a watch follows the lead's row and keeps its last value when a read fails", async () => {
  const { client, host, reads, upsert, reconnect } = await setup();
  const shown: unknown[] = [];
  const watch = new TeamRunWatch(client, lead, (run) => shown.push(run));
  expect(watch.state).toBeUndefined();
  await settle();
  expect(shown).toEqual([view(1)]);
  // The same row again is the whole signal.
  await upsert(lead);
  expect(reads).toHaveLength(2);
  expect(shown).toHaveLength(1);
  host.answer = () => view(2);
  await upsert(lead);
  expect(shown).toEqual([view(1), view(2)]);
  await upsert(member);
  expect(reads).toHaveLength(3);
  for (const error of [refusal(-32012), refusal(-32602), Error("timeout")]) {
    host.answer = () => {
      throw error;
    };
    await upsert(lead);
    expect(watch.state).toEqual(view(2));
  }
  client.disconnect();
  await watch.refresh();
  expect(watch.state).toEqual(view(2));
  host.answer = () => view(3);
  await reconnect();
  await settle();
  expect(shown).toEqual([view(1), view(2), view(3)]);
  // A view opened later starts with what is known.
  const second = new TeamRunWatch(client, lead, () => {});
  expect(second.state).toEqual(view(3));
  second.close();
  watch.close();
  const before = reads.length;
  await upsert(lead);
  expect(reads).toHaveLength(before);
});

test("a watch reads again when a hidden member appears or any member goes", async () => {
  const { client, host, reads, upsert, remove } = await setup();
  host.answer = () => view(1, { members: [{ profileName: "web", state: "unavailable" }] });
  const watch = new TeamRunWatch(client, lead, () => {});
  await settle();
  host.answer = () => view(1);
  await upsert({ ...member, team: { role: "member", id: "team.b" } });
  expect(reads).toHaveLength(1);
  await upsert(member);
  expect(watch.state).toEqual(view(1));
  await remove("member");
  expect(reads).toHaveLength(3);
  watch.close();
});

test("losing the lead takes the value away, and another account never gets it", async () => {
  const { client, host, upsert, remove } = await setup();
  const watch = new TeamRunWatch(client, lead, () => {});
  await settle();
  host.answer = () => {
    throw refusal(-32010);
  };
  await upsert(lead);
  expect(watch.state).toBeUndefined();
  host.answer = () => view(4);
  await upsert(lead);
  expect(watch.state).toEqual(view(4));
  await remove("lead");
  expect(watch.state).toBeUndefined();
  await upsert(lead);
  expect(watch.state).toEqual(view(4));
  client.retainProjects([]);
  expect(watch.state).toBeUndefined();
  client.unbind();
  expect(client.knownTeamRun(lead)).toBeUndefined();
  watch.close();
});

test("without directory push a watch asks again on its own", async () => {
  for (const push of [true, false]) {
    const { client, reads, fire } = await setup({ push });
    const watch = new TeamRunWatch(client, lead, () => {});
    await settle();
    await fire();
    expect(reads).toHaveLength(push ? 1 : 2);
    watch.close();
    await fire();
    expect(reads).toHaveLength(push ? 1 : 2);
  }
});

test("a new directory subscription reads the record again", async () => {
  const { client, host, reads, directory } = await setup();
  const watch = new TeamRunWatch(client, lead, () => {});
  await settle();
  expect(watch.state).toEqual(view(1));
  // This change falls between the old subscription and the new one's baseline,
  // so no update will ever tell of it.
  host.answer = () => view(2, { phase: "replied" });
  await directory.refresh();
  await settle();
  expect(watch.state).toEqual(view(2, { phase: "replied" }));
  watch.close();
  const before = reads.length;
  await directory.refresh();
  await settle();
  expect(reads).toHaveLength(before);
});
