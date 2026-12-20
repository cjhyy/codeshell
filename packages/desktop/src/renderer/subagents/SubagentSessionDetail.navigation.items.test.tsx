// N1–N8 replace SubagentSessionDetail.navigation.test.tsx.
import { expect, test } from "bun:test";
import { user } from "../../../scripts/session-items-fixture";
import { delayed, props } from "../test-utils/v3Host.fixture";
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

test("N1 direct detail goes back to grouped verified siblings, then opens exactly one", async () => {
  const h = await subagentHost({
    parent: [
      ...frames("a", "hidden"),
      start("b"),
      output("b"),
      { type: "agent_end", agentId: "b", error: "failure" },
      start("running"),
    ],
  });
  h.links.set("hidden", undefined);
  h.page.size = 2;
  let backs = 0;
  const f = await mountDetail(h, { ...target(), onBack: () => backs++ });
  expect(f.text()).toContain("Process a");
  expect(f.find("data-subagent-list")).toHaveLength(0);
  await f.back();
  await f.click("data-load-items", "siblings");
  await f.click("data-load-items", "siblings");
  expect(
    f.find("data-subagent-list-status").map((n) => props(n)["data-subagent-list-status"]),
  ).toEqual(["active", "completed", "failed"]);
  expect(f.find("data-subagent-list-id", "hidden")).toHaveLength(0);
  expect(f.reads()).toEqual(["a"]);
  expect(f.catalog().every((c) => c.params.sessionId === "parent")).toBe(true);
  expect(f.catalog().length).toBeGreaterThan(1);
  await f.select("b");
  expect(f.text()).toContain("Process b");
  expect(f.reads()).toEqual(["a", "b"]);
  expect(backs).toBe(0);
  await f.back();
  await f.click("data-subagent-action", "back-to-parent");
  expect(backs).toBe(1);
});

test("N2 no persisted target means no lookup or sibling list, even on refresh", async () => {
  const f = await mountDetail(await subagentHost(), {});
  expect(f.text()).toContain("从聊天消息中打开对应的子代理对话。");
  expect(f.find("data-subagent-action", "back-to-list")).toHaveLength(0);
  expect(props(f.find("data-subagent-action", "refresh")[0]).disabled).toBe(true);
  expect(f.count(open) + f.count(list)).toBe(0);
});

test("N3 sibling status and cancellation come from the Host page", async () => {
  const h = await subagentHost();
  const fetch = h.handlers[list]!;
  h.handlers[list] = async (p) => {
    const page = (await fetch(p)) as { data: any[] };
    if (!p.parentItemId) for (const i of page.data) if (i.itemId === "b") i.cancelled = true;
    return page;
  };
  const f = await mountDetail(h);
  await f.back();
  expect(f.find("data-subagent-list-status", "cancelled")).toHaveLength(1);
  expect(f.find("data-subagent-list-status", "completed")).toHaveLength(1);
  expect(f.text()).toContain("Title b");
});

test("N4 late sibling and detail responses cannot replace a new parent", async () => {
  const h = await subagentHost({ parent: frames("a"), other: frames("b") });
  const items = delayed(),
    catalog = delayed(),
    fetch = h.handlers[list]!;
  h.handlers[list] = (p) =>
    p.sessionId === "other" ? fetch(p) : p.parentItemId ? items.promise : catalog.promise;
  const f = await mountDetail(h);
  await f.back();
  expect(f.catalog()).toHaveLength(1);
  await f.render(target("b", "other"));
  await f.run(() => {
    items.resolve({ data: [] });
    catalog.reject(Error("obsolete"));
  });
  expect(f.text()).toContain("Process b");
  expect(f.find("role", "alert")).toHaveLength(0);
  await f.back();
  expect(f.find("data-subagent-list-id", "a")).toHaveLength(0);
});

test("N5 identical ids under different parents cannot share a delayed read", async () => {
  const h = await subagentHost({
    parent: frames("a"),
    other: [user("other"), start("a"), output("a", "Current parent")],
  });
  const old = delayed(),
    fetch = h.handlers[list]!;
  h.handlers[list] = (p) => (p.sessionId === "parent" ? old.promise : fetch(p));
  const f = await mountDetail(h);
  await f.render(target("a", "other"));
  await f.run(() => old.resolve({ data: [] }));
  expect(f.reads()).toEqual(["a", "a"]);
  expect(f.text()).toContain("Current parent");
  expect(f.text()).not.toContain("Process a");
});

test("N6 a new chat navigation nonce reopens the same detail from the list", async () => {
  const f = await mountDetail(await subagentHost());
  await f.back();
  await f.render({ ...target(), navigationNonce: 2 });
  expect(f.find("data-subagent-list")).toHaveLength(0);
  expect(f.text()).toContain("Process a");
  expect(f.count(read)).toBe(2);
});

test("N7 list refresh touches only metadata, hidden navigation does no work", async () => {
  const f = await mountDetail(await subagentHost());
  await f.back();
  const before = f.catalog().length;
  await f.refresh();
  expect(f.catalog().length).toBeGreaterThan(before);
  expect(f.catalog().every((c) => c.params.deferOutput)).toBe(true);
  await f.render({ ...target(), active: false });
  const queries = f.catalog().length;
  await f.run(() => window.dispatchEvent(new Event("codeshell:files-changed")));
  expect(f.catalog()).toHaveLength(queries);
  await f.render(target());
  expect(f.catalog().length).toBeGreaterThan(queries);
  expect(f.reads()).toEqual(["a"]);
});

test("N8 nested back shows only nested siblings, then the enclosing process", async () => {
  let backs = 0;
  const f = await mountDetail(await subagentHost({ parent: nested }), {
    ...target(),
    onBack: () => backs++,
  });
  await f.enter();
  expect(f.text()).toContain("Process nested");
  await f.back();
  expect(f.find("data-subagent-list-id", "nested")).toHaveLength(1);
  expect(f.find("data-subagent-list-id", "a")).toHaveLength(0);
  await f.click("data-subagent-action", "back-to-parent");
  expect(f.text()).toContain("Process a");
  expect(f.text()).not.toContain("Process nested");
  expect(backs).toBe(0);
});
