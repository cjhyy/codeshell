// D1–D16 replace SubagentSessionDetail.test.tsx. See the migration table.
import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { result, tool, user } from "../../../scripts/session-items-fixture";
import { all, cleanup, content, delayed, props, tick } from "../test-utils/v3Host.fixture";
import { BackgroundShellPanel } from "../panels/BackgroundShellPanel";
import { useWorkbenchFeed } from "../app/useWorkbenchFeed";
import { SubagentSessionDetail } from "./SubagentSessionDetail";
import type { SubagentSelection } from "./SubagentNavigation";
import {
  frames,
  list,
  mountDetail,
  nested,
  open,
  output,
  read,
  start,
  subagentHost,
  target,
} from "./subagentHost.fixture";

async function bench(h: Awaited<ReturnType<typeof subagentHost>>) {
  const el = document.createElement("div"),
    root = createRoot(el);
  const selections: SubagentSelection[] = [];
  cleanup.push(() => act(() => root.unmount()));
  function Workbench() {
    const [selected, set] = React.useState<SubagentSelection>();
    const feed = useWorkbenchFeed({
      projectId: "p",
      sessionId: "parent",
      bucket: "p::parent",
      pending: false,
      setBusyForKey() {},
      queuedInputs: {},
      setQueuedInputs() {},
      steeredIdsRef: React.useRef(new Set()),
      injectedSteerIdsRef: React.useRef(new Set()),
      mainChatRef: React.useRef({}),
      dispatchMain() {},
    });
    return (
      <>
        <main>
          {feed.render?.(undefined, (next) => {
            selections.push(next);
            set(next);
          })(0, null, {})}
        </main>
        {selected && (
          <aside>
            <SubagentSessionDetail {...selected} onBack={() => set(undefined)} />
          </aside>
        )}
      </>
    );
  }
  await act(async () => {
    root.render(<Workbench />);
    await tick();
  });
  const find = (key: string, id?: string) =>
    all(el).filter((n) => (id === undefined ? props(n)[key] !== undefined : props(n)[key] === id));
  const click = (key: string, id?: string) =>
    act(async () => {
      const node = find(key, id)[0];
      expect(node).toBeDefined();
      props(node).onClick({ currentTarget: node, stopPropagation() {} });
      await tick();
    });
  return {
    el,
    selections,
    find,
    click,
    main: () => all(el).find((n) => n.nodeName === "MAIN"),
    detail: () => all(el).find((n) => n.nodeName === "ASIDE"),
  };
}

test("D1 background status has no child navigation or history reads", async () => {
  const h = await subagentHost();
  Object.assign(window.codeshell, {
    listBackgroundWork: async () => ({
      items: [
        {
          kind: "subagent",
          agentId: "a",
          description: "Read document",
          status: "failed",
          startedAt: 1,
          sourceSession: { sessionId: "other", shortId: "other", current: false },
        },
      ],
    }),
  });
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => act(() => root.unmount()));
  await act(async () => {
    root.render(<BackgroundShellPanel sessionId="parent" />);
    await tick();
  });
  await act(async () => {
    window.dispatchEvent(new Event("codeshell:files-changed"));
    await tick();
  });
  const row = all(el).find((n) => n.nodeName === "LI" && content(n).includes("Read document"));
  expect(content(row)).toContain("失败");
  expect(all(row).filter((n) => n.nodeName === "BUTTON")).toHaveLength(0);
  expect(h.count(open) + h.count(list)).toBe(0);
});

test("D2 a verified workbench card opens a reused child by item address, back via siblings", async () => {
  const h = await subagentHost();
  h.links.set("a", "reused");
  const b = await bench(h);
  await b.click("data-disclosure", "subAgent");
  await b.click("data-open-child");
  expect(b.selections[0]).toMatchObject({ ...target(), childSessionId: "reused" });
  expect(content(b.detail())).toContain("Process a");
  expect(
    h.calls
      .filter((c) => c.method === list)
      .every(
        (c) =>
          c.params.sessionId === "parent" &&
          c.params.parentItemId === "a" &&
          c.params.turnId === "run",
      ),
  ).toBe(true);
  expect(h.count(open)).toBe(1);
  await b.click("data-subagent-action", "back-to-list");
  expect(b.find("data-subagent-list-id", "b")).toHaveLength(1);
  await b.click("data-subagent-action", "back-to-parent");
  expect(b.detail()).toBeUndefined();
  expect(content(b.main())).toContain("Parent conversation");
});

test("D3 delivery alone never grants an entry, inline steps still load", async () => {
  const h = await subagentHost({
    parent: [
      user("ask"),
      start("a"),
      output("a"),
      { type: "agent_end", agentId: "a", delivery: { childSessionId: "delivery" } },
    ],
  });
  h.links.set("a", undefined);
  const b = await bench(h);
  await b.click("data-disclosure", "subAgent");
  expect(b.find("data-open-child")).toHaveLength(0);
  expect(content(b.main())).toContain("Process a");
  expect(h.reads()).toEqual(["a"]);
  expect(h.count(open, "delivery")).toBe(0);
});

test("D4 the dock preserves the parent DOM, selection and subsequent output", async () => {
  const h = await subagentHost();
  const b = await bench(h);
  const parent = b.main(),
    turn = b.find("data-turn-id")[0];
  await b.click("data-disclosure", "subAgent");
  await b.click("data-open-child");
  await act(async () => {
    h.append("parent", [{ type: "text_delta", text: "Parent keeps working" }]);
    await tick();
  });
  expect(content(parent)).toContain("Parent keeps working");
  expect(b.main()).toBe(parent);
  expect(b.find("data-turn-id")[0]).toBe(turn);
  expect(content(b.detail())).not.toContain("Parent keeps working");
  expect(h.client.selectedSessionId).toBe("parent");
  expect(h.count(open)).toBe(1);
});

test("D5 inactive dock defers reads and retains the sibling screen", async () => {
  const f = await mountDetail(await subagentHost(), { ...target(), active: false });
  expect(f.count(open)).toBe(0);
  await f.render(target());
  expect(f.text()).toContain("Process a");
  await f.back();
  const before = f.reads().length;
  await f.render({ ...target(), active: false });
  await f.render(target());
  expect(f.find("data-subagent-list")).toHaveLength(1);
  expect(f.reads()).toHaveLength(before);
});

test("D6 hiding retires late reads even after reopening the same target", async () => {
  const h = await subagentHost(),
    first = delayed();
  const fetch = h.handlers[list]!;
  h.handlers[list] = () => first.promise;
  const f = await mountDetail(h);
  await f.render({ ...target(), active: false });
  h.handlers[list] = fetch;
  await f.render(target());
  await f.run(() => first.resolve({ data: [] }));
  expect(f.text()).toContain("Process a");
});

test("D7 a prop change selects exactly one sibling with no generic picker", async () => {
  const f = await mountDetail(await subagentHost());
  expect(f.text()).toContain("Title a");
  await f.render(target("b"));
  expect(f.text()).toContain("Title b");
  expect(f.text()).toContain("Process b");
  expect(f.text()).not.toContain("Process a");
  expect(f.find("role", "combobox")).toHaveLength(0);
  expect(f.reads()).toEqual(["a", "b"]);
});

test("D8 hidden nested details stop reading, reopening rechecks the nested target", async () => {
  const f = await mountDetail(await subagentHost({ parent: nested }));
  await f.enter();
  expect(f.text()).toContain("Process nested");
  await f.render({ ...target(), active: false });
  const count = f.calls.length;
  await f.run(() => window.dispatchEvent(new Event("codeshell:files-changed")));
  expect(f.calls.length).toBe(count);
  await f.render(target());
  expect(f.text()).toContain("Process nested");
  expect(f.reads().at(-1)).toBe("nested");
});

test("D9 targetless panel has only the existing chat hint", async () => {
  const f = await mountDetail(await subagentHost(), { parentSessionId: "parent" });
  expect(f.text()).toContain("从聊天消息中打开对应的子代理对话。");
  expect(f.find("role", "combobox")).toHaveLength(0);
  expect(f.count(open)).toBe(0);
});

test("D10 task inbox resolves a later verified link, a late former page cannot replace it", async () => {
  const h = await subagentHost(),
    first = delayed();
  h.page.size = 1;
  const fetch = h.handlers[list]!;
  h.handlers[list] = (p) => (p.parentItemId === "a" ? first.promise : fetch(p));
  const f = await mountDetail(h);
  await f.render({ parentSessionId: "parent", childSessionId: "session-b" });
  expect(f.catalog().map((c) => c.params.cursor)).toEqual([undefined, "1", "2"]);
  await f.run(() => first.reject(Error("old")));
  expect(f.text()).toContain("Process b");
  expect(f.find("role", "alert")).toHaveLength(0);
});

test("D11 nested steps use the same root Session and initiating turn", async () => {
  const f = await mountDetail(await subagentHost({ parent: nested }));
  await f.enter();
  expect(f.text()).toContain("Process nested");
  expect(f.calls.filter((c) => c.method === list).at(-1)?.params).toMatchObject({
    sessionId: "parent",
    turnId: "run",
    parentItemId: "nested",
  });
  expect(f.count(open)).toBe(1);
  expect(f.client.selectedSessionId).toBeUndefined();
});

test("D12 a failed detail read can be retried without exposing stale data", async () => {
  const h = await subagentHost(),
    fetch = h.handlers[list]!;
  h.handlers[list] = () => {
    throw Error("read failed");
  };
  const f = await mountDetail(h);
  expect(f.find("role", "alert")).toHaveLength(1);
  h.handlers[list] = fetch;
  await f.refresh();
  expect(f.text()).toContain("Process a");
  expect(f.find("role", "alert")).toHaveLength(0);
});

test("D13 unrelated work and file events neither refetch nor replace the child row", async () => {
  const f = await mountDetail(await subagentHost());
  const node = f.find("data-item-type", "agentMessage")[0];
  expect(node).toBeDefined();
  await f.run(() => {
    window.dispatchEvent(new Event("codeshell:files-changed"));
    f.append("parent", [{ type: "text_delta", text: "new parent output" }]);
  });
  expect(f.find("data-item-type", "agentMessage")[0]).toBe(node);
  expect(f.reads()).toEqual(["a"]);
  expect(f.text()).not.toContain("new parent output");
});

test("D14 paging appends typed rows, keeps the first row and refresh replaces rewritten content", async () => {
  const h = await subagentHost({
    parent: [
      user("parent"),
      start("a"),
      output("a"),
      { ...tool("cmd", "commandExecution", { command: "pwd" }), agentId: "a" },
      { ...result("cmd", "/repo"), agentId: "a" },
    ],
  });
  h.page.size = 1;
  const f = await mountDetail(h);
  const node = f.find("data-item-type", "agentMessage")[0];
  expect(f.text()).toContain("Process a");
  await f.click("data-load-items", "a");
  expect(f.find("data-item-type", "commandExecution")).toHaveLength(1);
  expect(f.find("data-item-type", "agentMessage")[0]).toBe(node);
  h.replace("parent", [user("parent"), start("a"), output("a", "Rewritten")], "replacement");
  await f.run(() => h.emit({ type: "disconnected" }));
  expect(f.text()).not.toContain("Process a");
  await f.run(h.connect);
  expect(f.text()).toContain("Rewritten");
  expect(f.text()).not.toContain("Process a");
  expect(f.find("data-item-type", "commandExecution")).toHaveLength(0);
});

test("D15 repeated descriptions cannot substitute a missing or revoked child link", async () => {
  const h = await subagentHost();
  h.links.set("a", undefined);
  const b = await bench(h);
  await b.click("data-disclosure", "subAgent");
  expect(b.find("data-open-child")).toHaveLength(0);
  await act(async () => {
    const n = b.find("data-disclosure", "subAgent")[1];
    props(n).onClick({ currentTarget: n });
  });
  expect(b.find("data-open-child")).toHaveLength(1);
  h.links.set("b", "different");
  const before = h.reads().length;
  await b.click("data-open-child");
  expect(h.count(read)).toBeGreaterThan(0);
  expect(h.reads()).toHaveLength(before);
  expect(content(b.detail() ?? document.createElement("div"))).not.toContain("Process b");
});

test("D16 status alone preserves the selected grandchild", async () => {
  const f = await mountDetail(await subagentHost({ parent: nested }));
  await f.enter();
  await f.run(() =>
    f.send("parent", "session-v2/session/status", {
      status: { sessionId: "parent", runState: "idle", pending: { questions: [], approvals: [] } },
    }),
  );
  expect(f.text()).toContain("Process nested");
  expect(f.find("data-subagent-list")).toHaveLength(0);
});

test("a nested inline disclosure shows its own steps without an independent link", async () => {
  const h = await subagentHost({ parent: nested });
  h.links.set("nested", undefined);
  const f = await mountDetail(h);
  await f.click("data-disclosure", "subAgent");
  expect(f.text()).toContain("Process nested");
  expect(f.find("data-open-child")).toHaveLength(0);
  expect(f.reads()).toEqual(["a", "nested"]);
});

test("a live delta updates its own child, removal and access revocation retire it", async () => {
  const f = await mountDetail(
    await subagentHost({ parent: [user("run"), start("a"), output("a")] }),
  );
  const itemId = props(f.find("data-item-type", "agentMessage")[0])["data-item-id"];
  await f.run(() =>
    f.send("parent", "session-v2/item/agentMessage/delta", {
      turnId: "run",
      itemId,
      offset: "Process a".length,
      delta: " live",
    }),
  );
  // StreamingMarkdown throttles its active text for 120 ms.
  await f.run(() => new Promise((resolve) => setTimeout(resolve, 150)));
  expect(f.text()).toContain("Process a live");
  await f.run(() =>
    f.send("parent", "session-v2/item/removed", {
      turnId: "run",
      itemIds: [itemId],
      removedOrdinal: 4,
    }),
  );
  expect(f.text()).not.toContain("Process a");
  await f.run(() =>
    f.emit({
      type: "notice",
      notice: { method: "session-v2/accessRevoked", params: { sessionId: "parent" } },
    }),
  );
  expect(f.text()).not.toContain("Title a");
  expect(f.find("data-subagent-process")).toHaveLength(0);
});

test("an inbox id cannot choose between two launches of the same child", async () => {
  const h = await subagentHost();
  h.links.set("b", "session-a");
  const f = await mountDetail(h, { parentSessionId: "parent", childSessionId: "session-a" });
  expect(f.reads()).toEqual([]);
  expect(f.text()).not.toContain("Process a");
  await f.back();
  expect(f.find("data-subagent-list-id")).toHaveLength(2);
  await f.select("b");
  expect(f.text()).toContain("Process b");
});

test("a running child belongs to its initiating turn after the parent moves on", async () => {
  const h = await subagentHost({
    parent: [
      user("begin"),
      start("a"),
      { type: "agent_backgrounded", agentId: "a" },
      { type: "turn_complete", reason: "completed", text: "first" },
      { ...user("next", "next"), runId: "later" },
      { ...output("a", "late step"), runId: "later" },
    ],
  });
  const f = await mountDetail(h);
  expect(f.text()).toContain("late step");
  expect(f.calls.find((c) => c.method === list)?.params).toMatchObject({
    turnId: "run",
    parentItemId: "a",
  });
});
