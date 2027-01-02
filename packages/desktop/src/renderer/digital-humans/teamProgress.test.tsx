import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionDirectoryEntry, TeamRunView } from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, teamProgress, type KnownTeamRun } from "@cjhyy/code-shell-session-client";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { all, content, props } from "../messages/session/SessionMessages.fixture";
import type { TeamChat } from "./teamChat";
import type { TeamParticipant } from "./teamPresentation";
import { DeliveryLabel, TeamProgressSummary, TeamSteps } from "./TeamMemberDetails";
import { useTeamRun } from "./useTeamRun";

type Order = TeamRunView["orders"][number];
const steps = [
  { members: ["web", "qa"], task: "Evaluate" },
  { members: ["web"], task: "Summarize" },
];
const member = (id: string, activity = "idle") =>
  ({ profileName: id, label: id, sessionId: id, activity, lead: id === "lead" }) as TeamParticipant;
const order = (id: string, name: string, step: number, fields: Partial<Order> = {}): Order => ({
  ...{ messageId: id, member: name, step, round: 1, status: "started", createdAt: 1 },
  ...fields,
});
const reported = { status: "completed", finishedAt: 2, reportedAt: 3 } as const;
const record = (fields: Partial<TeamRunView> = {}): TeamRunView => ({
  ...{ version: 1, round: 1, phase: "working", members: [], orders: [] },
  steps: { total: 2, finished: 0 },
  ...fields,
});
const chat = (run: KnownTeamRun, plan: typeof steps | undefined = steps) =>
  ({
    ...{ lead: member("lead"), members: [member("web"), member("qa")], dormant: [] },
    ...{ team: { steps: plan }, run },
    progress: teamProgress(
      run,
      plan?.map((step) => step.members),
    ),
  }) as unknown as TeamChat;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});
async function draw(node: React.ReactNode) {
  ensureMiniDom();
  act(() => root?.unmount());
  const el = document.createElement("div");
  root = createRoot(el);
  await act(async () => root!.render(node));
  return {
    text: content(el),
    values: (key: string) =>
      all(el).flatMap((node) => (props(node)[key] === undefined ? [] : [props(node)[key]])),
  };
}

test("steps and deliveries come from the record alone", async () => {
  const run = record({
    steps: { total: 2, finished: 1 },
    orders: [
      order("c", "web", 1, { status: "queued" }),
      order("b", "web", 0, reported),
      order("a", "qa", 0, reported),
    ],
  });
  const view = await draw(<TeamSteps chat={chat(run)} />);
  expect(view.values("data-team-delivery")).toEqual(["responded", "responded", "queued"]);
  const summary = await draw(<TeamProgressSummary chat={chat(run)} />);
  expect(summary.text).toContain("2/3");
  // A second word for "running" beside the member's own activity says nothing new.
  const busy = chat(record({ orders: [order("a", "web", 0)] }));
  const label = (one: TeamParticipant) => draw(<DeliveryLabel chat={busy} member={one} />);
  expect((await label(member("web", "running"))).values("data-team-delivery")).toEqual([]);
  expect((await label(member("web"))).values("data-team-delivery")).toEqual(["running"]);
});

test("reports complete, lead replied, blocked and unverifiable read differently", async () => {
  const replied = async (phase: TeamRunView["phase"]) =>
    (await draw(<TeamProgressSummary chat={chat(record({ phase }))} />)).values(
      "data-team-lead-replied",
    );
  expect(await replied("working")).toEqual([]);
  expect(await replied("reports_complete")).toEqual([false]);
  expect(await replied("replied")).toEqual([true]);
  const blocked = record({
    phase: "blocked",
    orders: [order("a", "web", 0, { status: "cancelled", reason: "stopped" })],
  });
  const stopped = await draw(<TeamProgressSummary chat={chat(blocked)} />);
  expect(stopped.values("data-team-blocked")).toHaveLength(1);
  const plan = await draw(<TeamSteps chat={chat(blocked)} />);
  expect(plan.values("data-team-delivery")).toEqual(["cancelled", "notStarted", "notStarted"]);
  const legacy = await draw(<TeamProgressSummary chat={chat(null)} />);
  expect(legacy.values("data-team-unverified")).toHaveLength(1);
  expect((await draw(<TeamProgressSummary chat={chat(undefined)} />)).text).toBe("");
});

test("only the open group is followed, a failed read keeps its record, and leaving ends it", async () => {
  ensureMiniDom();
  const lead = (sessionId: string) =>
    ({
      ...{ hostId: "h", projectId: "p", sessionId, createdAt: 1 },
      team: { role: "lead", id: "team." + sessionId },
    }) as SessionDirectoryEntry;
  const timers = new Set<() => void>();
  const reads: string[] = [];
  let answer: () => TeamRunView | null = () => record();
  const client = new SessionClient({
    profile: "desktop",
    clock: {
      schedule(_ms, run) {
        timers.add(run);
        return () => void timers.delete(run);
      },
    },
  });
  await client.connect(
    {
      listen: () => () => {},
      request: async (method, params: any) => {
        if (method === "initialize")
          return {
            ...{ hostId: "h", sessionVersion: 3 },
            capabilities: {
              methods: ["session-v2/sessions/list"],
              ...{ push: false, maxTurnsPage: 100, maxItemsPage: 200 },
            },
          } as never;
        reads.push(params.sessionId);
        const { hostId, projectId, sessionId } = params;
        const scope = { kind: "run", hostId, projectId, sessionId, teamId: "team." + sessionId };
        return { ...scope, run: answer() } as never;
      },
    },
    "device",
  );
  const poll = () =>
    act(async () => {
      for (const run of [...timers]) if (timers.delete(run)) run();
      await flushMicrotasks();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  let open: SessionDirectoryEntry | undefined = lead("one");
  const { result, rerender, unmount } = await renderHook(() => useTeamRun(client, open));
  await poll();
  expect(result.current).toEqual(record());
  answer = () => {
    throw Error("offline");
  };
  await poll();
  expect(result.current).toEqual(record());
  // The same group in a new directory row keeps its watch.
  const watches = timers.size;
  open = lead("one");
  await rerender();
  expect(timers.size).toBe(watches);
  answer = () => null;
  reads.length = 0;
  open = lead("two");
  await rerender();
  await poll();
  expect(timers.size).toBe(watches);
  expect(new Set(reads)).toEqual(new Set(["two"]));
  expect(result.current).toBeNull();
  // Coming back starts with what is known.
  answer = () => {
    throw Error("offline");
  };
  open = lead("one");
  await rerender();
  expect(result.current).toEqual(record());
  await unmount();
  expect(timers.size).toBe(0);
  client.dispose();
});
