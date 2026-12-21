/* global window */
// Browser fixtures run through the same Desktop connection and v3 schemas as the workbench.
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { installDesktopSessions } from "../src/renderer/session-connection";
import { fixture, project, user, delta, tool, result } from "./session-items-fixture";

export async function setupAgents(scenarios) {
  const host = await fixture([]);
  host.client.dispose();
  function snapshot(id) {
    const { agents, process } = scenarios(id);
    const frames = [user("Parent conversation " + id)];
    for (const { itemId, parentItemId, name } of agents) {
      frames.push({
        type: "agent_start",
        agentId: itemId,
        name,
        parentAgentId: parentItemId,
        description: "Repeated task",
      });
      const steps = process
        ? [
            delta("Inspect files before summarizing."),
            tool("read-" + itemId),
            result("read-" + itemId, "File contents"),
            delta("Summary for " + itemId + ": " + window.snapshotRevision),
          ]
        : [delta("Exact process " + itemId)];
      for (const step of steps) frames.push({ ...step, agentId: itemId });
      frames.push({ type: "agent_end", agentId: itemId });
    }
    const { open, children } = project(frames, id);
    function link(item) {
      if (item.type !== "subAgent") return item;
      const { verified, ...row } = agents.find((a) => a.itemId === item.itemId);
      return {
        ...item,
        ...row,
        childSessionId: verified === false ? undefined : "linked-" + item.itemId,
      };
    }
    const turns = open.turns.map((t) => ({ ...t, items: t.items.map(link) }));
    const rows = (parent) =>
      parent ? children("run", parent).map(link) : turns.flatMap((t) => t.items);
    return { open: { ...open, session: { ...open.session, projectId: "project" }, turns }, rows };
  }
  const handlers = host.handlers;
  const unavailable = Error("Catalog unavailable");
  handlers["session-v2/sessions/open"] = ({ sessionId }) => snapshot(sessionId).open;
  handlers["session-v2/sessions/subscribe"] = ({ sessionId }) => ({
    subscriptionId: "sub-" + sessionId,
    epoch: "epoch",
    watermark: snapshot(sessionId).open.watermark,
  });
  handlers["session-v2/items/read"] = ({ sessionId, itemIds }) => {
    window.actions.push(["read", sessionId, ...itemIds]);
    const { rows } = snapshot(sessionId);
    const all = rows();
    for (const item of all) if (item.type === "subAgent") all.push(...rows(item.itemId));
    const data = all.filter((i) => itemIds.includes(i.itemId));
    return { data, missing: itemIds.filter((id) => !data.some((i) => i.itemId === id)) };
  };
  handlers["session-v2/items/list"] = async (query) => {
    const { sessionId, parentItemId, cursor, deferOutput } = query;
    const { delay, catalogError, pageSize } = scenarios(sessionId);
    const items = snapshot(sessionId).rows(parentItemId);
    if (deferOutput) window.actions.push(["catalog", query]);
    else window.actions.push(["steps", parentItemId]);
    if (deferOutput && catalogError) throw unavailable;
    if (delay)
      await new Promise((resolve) => {
        window[deferOutput ? "resolveOldCatalog" : "resolveOldSteps"] = resolve;
      });
    const offset = Number(cursor ?? 0);
    const end = offset + (deferOutput && pageSize ? pageSize : query.limit);
    return {
      data: items.slice(offset, end),
      nextCursor: end < items.length ? String(end) : undefined,
    };
  };
  let emit;
  const sessionV3Bridge = {
    unassignedProject: "none",
    listen(fn) {
      emit = fn;
      return () => {};
    },
  };
  window.codeshell = { ...window.codeshell, sessionV3: sessionV3Bridge };
  const shell = installDesktopSessions();
  emit({
    type: "ready",
    frameGeneration: 1,
    retireSession() {},
    async request(method, params) {
      try {
        const schema = sessionV3[method];
        const result = await handlers[method](schema.params.parse(params));
        return { ok: true, result: schema.result.parse(result) };
      } catch (error) {
        if (error !== unavailable) throw error;
        return { ok: false, code: -32603 };
      }
    },
  });
  await shell.ready();
}
