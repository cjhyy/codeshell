import { expect, test } from "bun:test";
import {
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionItemLimits,
  sessionStatus,
} from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "./session-directory-service.js";
import type { LiveStatus } from "./session-live-read.js";
import {
  SessionLiveConnection,
  SessionLiveSource,
  type LiveNotice,
  type LiveBatch,
} from "./session-live-subscriptions.js";

const subscribe = "session-v2/sessions/subscribe";
const params = { hostId: "host", sessionId: "test", incarnation: "stream", since: 0 };
const turn = {
  turnId: "t",
  ordinal: 1,
  updatedOrdinal: 2,
  status: "completed",
  stats: { operations: 0, byType: {}, backgroundRunning: 0, subAgents: 0 },
} as const;
function batch(): LiveBatch {
  return {
    watermark: 2,
    turns: [turn],
    items: [],
    removed: [],
    assertCurrent() {},
    scope: "scope",
    status: { sessionId: "test", runState: "idle", pending: { questions: [], approvals: [] } },
  };
}
test("register before reading, reply before replay, synchronize only complete frames", async () => {
  const source = new SessionLiveSource();
  const sent: LiveNotice[] = [];
  let reads = 0;
  const client = new SessionLiveConnection({
    source,
    read: async () => {
      if (++reads === 1) source.invalidate("test");
      return reads === 1
        ? batch()
        : { ...batch(), turns: [{ ...turn, updatedOrdinal: 3 }], watermark: 3 };
    },
    send(notice) {
      sent.push(notice);
      return true;
    },
  });
  const reply = await client.request(subscribe, params);
  expect(sent).toEqual([]);
  if ("error" in reply) throw Error(reply.error.message);
  reply.delivered();
  await Bun.sleep(20);
  expect(sent.map((n) => n.params.n)).toEqual(sent.map((_, i) => i + 1));
  expect(sent.filter((n) => n.method.endsWith("completed")).at(-1)?.params).toMatchObject({
    turn: { updatedOrdinal: 3 },
  });
  expect(sent.at(-1)?.params).toMatchObject({ watermark: 3 });
  client.close();
  source.invalidate("test");
  await Bun.sleep(1);
  expect(reads).toBe(2);
});
test("late reads can't publish or survive a closed connection", async () => {
  const source = new SessionLiveSource();
  const client = new SessionLiveConnection({
    source,
    read: async () => batch(),
    send() {
      throw Error("late");
    },
  });
  const pending = client.request(subscribe, params);
  client.close();
  expect(await pending).toMatchObject({ error: { code: -32010 } });
});

test("only remote connections evict oldest, never renumber other subscribers", async () => {
  for (const remote of [true, false]) {
    const sent: LiveNotice[] = [];
    const source = new SessionLiveSource();
    const client = new SessionLiveConnection({
      hostId: "host",
      remote,
      source,
      read: async (p) => ({ ...batch(), status: undefined, scope: p.sessionId }),
      send(n) {
        sent.push(n);
        return true;
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const reply = await client.request(subscribe, { ...params, sessionId: String(i) });
      if ("error" in reply || !("subscriptionId" in reply.result)) throw Error("No subscription");
      expect(reply.result.evicted).toBe(i === 4 && remote ? "0" : undefined);
      ids.push(reply.result.subscriptionId);
      reply.delivered();
    }
    expect(sent.filter((n) => n.method.endsWith("unsubscribed")).map((n) => n.params)).toEqual(
      remote ? [{ sessionId: "0", subscriptionId: ids[0], reason: "limit", n: 3 }] : [],
    );
    expect(client.has("0")).toBe(!remote);
    expect(sent.filter((n) => n.params.n === 1)).toHaveLength(5);
    expect(
      await client.request("session-v2/sessions/unsubscribe", {
        hostId: "other",
        subscriptionId: ids[4],
      }),
    ).toMatchObject({ error: { code: -32010 } });
    expect(client.has("4")).toBe(true);
    client.close();
  }
});

test("a stream whose access scope changed ends to be opened again, not as revoked", async () => {
  const source = new SessionLiveSource(),
    sent: LiveNotice[] = [];
  let version = 0;
  const client = new SessionLiveConnection({
    source,
    read: async () => ({ ...batch(), scope: String(++version) }),
    send(n) {
      sent.push(n);
      return true;
    },
  });
  const reply = await client.request(subscribe, params);
  if ("error" in reply) throw Error("rejected");
  reply.delivered();
  const prior = sent.length;
  source.invalidate("test");
  await Bun.sleep(10);
  expect(sent.slice(prior)).toMatchObject([
    { method: "session-v2/session/unsubscribed", params: { reason: "removed" } },
  ]);
  expect(client.has("test")).toBe(false);
});

test("summary keeps progress and messages, only explicitly expanded turns carry private tool details", async () => {
  const base = {
    ordinal: 1,
    ordinalInFrame: 0,
    updatedOrdinal: 2,
    status: "completed",
    source: { channel: "native" },
  } as const;
  const items = ["a", "b"].flatMap((turnId) => [
    { ...base, turnId, itemId: "m", type: "agentMessage" as const, text: { text: "visible" } },
    {
      ...base,
      turnId,
      itemId: "secret",
      type: "reasoning" as const,
      text: { text: "reason-" + turnId },
    },
    {
      ...base,
      turnId,
      itemId: "call",
      type: "commandExecution" as const,
      command: { text: "command-" + turnId },
      args: { value: { text: "arg-" + turnId } },
      result: { text: "result-" + turnId },
    },
    {
      ...base,
      turnId,
      itemId: "diff",
      type: "fileChange" as const,
      scope: "tool" as const,
      files: [{ path: "x", diff: { text: "patch-" + turnId } }],
    },
  ]);
  const sent: LiveNotice[] = [];
  const client = new SessionLiveConnection({
    source: new SessionLiveSource(),
    read: async () => ({ ...batch(), items }),
    send(n) {
      sent.push(n);
      return true;
    },
  });
  const reply = await client.request(subscribe, { ...params, view: "summary", fullTurnIds: ["b"] });
  if ("error" in reply) throw Error("rejected");
  reply.delivered();
  const wire = JSON.stringify(sent);
  expect(wire).toContain("visible");
  for (const label of ["reason", "command", "arg", "result", "patch"]) {
    expect(wire).not.toContain(label + "-a");
    expect(wire).toContain(label + "-b");
  }
  expect(sent.map((n) => n.params.n)).toEqual(sent.map((_, i) => i + 1));
  client.close();
});

test("a reconnect brings every reply of a finished turn, not only its final one", async () => {
  const at = { ordinalInFrame: 0, status: "completed", source: { channel: "native" } } as const;
  const reply = (itemId: string, ordinal: number, parentItemId?: string) => ({
    ...at,
    turnId: "a",
    itemId,
    ordinal,
    updatedOrdinal: ordinal,
    type: "agentMessage" as const,
    text: { text: itemId },
    ...(parentItemId && { parentItemId }),
  });
  const turn = {
    turnId: "a",
    ordinal: 1,
    updatedOrdinal: 5,
    status: "completed" as const,
    finalAgentItemId: "C",
    stats: { operations: 2, subAgents: 0, byType: { agentMessage: 3 }, backgroundRunning: 0 },
  };
  const sent: LiveNotice[] = [];
  const client = new SessionLiveConnection({
    source: new SessionLiveSource(),
    read: async () => ({
      ...batch(),
      turns: [turn],
      items: [reply("A", 1), reply("B", 3), reply("child", 4, "p"), reply("C", 5)],
    }),
    send(n) {
      sent.push(n);
      return true;
    },
  });
  const answer = await client.request(subscribe, { ...params, view: "summary" });
  if ("error" in answer) throw Error("rejected");
  answer.delivered();
  expect(
    sent.flatMap((n) => ("item" in n.params ? [(n.params.item as { itemId: string }).itemId] : [])),
  ).toEqual(["A", "B", "C"]);
  client.close();
});

test("an expiring waiter wakes exactly its own subscription, without an output event", async () => {
  const source = new SessionLiveSource();
  let reads = 0;
  const client = new SessionLiveConnection({
    source,
    read: async () => ({ ...batch(), expiresAt: ++reads === 1 ? Date.now() + 20 : undefined }),
    send: () => true,
  });
  const response = await client.request(subscribe, params);
  if ("error" in response) throw Error("rejected");
  response.delivered();
  await Bun.sleep(80);
  expect(reads).toBe(2);
  client.close();
});

test("a failed output publication retires the live stream instead of acknowledging a gap", async () => {
  const source = new SessionLiveSource(),
    seen: LiveNotice[] = [];
  let resyncs = 0;
  const client = new SessionLiveConnection({
    source,
    read: async () => batch(),
    send: (n) => {
      seen.push(n);
      return true;
    },
    resync: () => resyncs++,
  });
  const response = await client.request(subscribe, params);
  if ("error" in response) throw Error("rejected");
  response.delivered();
  const count = seen.length;
  source.publish(params.sessionId, {
    type: "text_delta",
    text: "unverified",
    outputRecovery: "incomplete",
  });
  await Bun.sleep(70);
  expect(seen).toHaveLength(count);
  expect(resyncs).toBe(1);
  expect(client.has(params.sessionId)).toBe(false);
});

test("a new journal arriving between a successful read and transport acceptance invalidates the reply", async () => {
  const source = new SessionLiveSource();
  const cursor = (identity: string) =>
    Buffer.from(JSON.stringify({ identity, hash: "0".repeat(64) })).toString("base64url");
  const checkpoint = (identity: string) =>
    source.publish("test", { type: "output_checkpoint", outputCursor: cursor(identity) });
  checkpoint("original");
  const seen: LiveNotice[] = [];
  const client = new SessionLiveConnection({
    source,
    read: async () => ({ ...batch(), identity: "original" }),
    send: (notice) => {
      seen.push(notice);
      return true;
    },
  });
  const accepted = await client.request(subscribe, params);
  if ("error" in accepted) throw Error("rejected");
  checkpoint("replacement");
  expect(() => accepted.assertCurrent()).toThrow();
  accepted.cancel();
  expect(seen).toHaveLength(0);
  client.close();
});

test("remote delivery validates the offer again before replacing or evicting a watch", async () => {
  const source = new SessionLiveSource();
  let valid = true,
    resets = 0;
  const sent: LiveNotice[] = [];
  const client = new SessionLiveConnection({
    source,
    remote: true,
    send(n) {
      sent.push(n);
      return true;
    },
    resync() {
      resets++;
    },
    read: async (p) => ({
      ...batch(),
      status: undefined,
      assertCurrent() {
        if (p.sessionId === "new" && !valid) throw Error("expired");
      },
    }),
  });
  const watch = async (sessionId: string) => {
    const answer = await client.request(subscribe, { ...params, sessionId });
    if ("error" in answer) throw Error(answer.error.message);
    answer.assertCurrent();
    return answer;
  };
  try {
    for (const id of ["a", "b", "c", "d"]) (await watch(id)).delivered();
    sent.length = 0;
    const offer = await watch("new");
    valid = false;
    offer.delivered();
    offer.delivered();
    expect(sent).toEqual([]);
    expect(resets).toBe(1);
    expect(client.has("a")).toBe(true);
    const canceled = await watch("b");
    const queued = watch("b");
    canceled.cancel();
    canceled.delivered();
    const replacement = await queued;
    expect(replacement.result).not.toHaveProperty("evicted");
    replacement.cancel();
    expect(client.has("b")).toBe(true);
    expect(sent).toEqual([]);
    expect(resets).toBe(1);
  } finally {
    client.close();
  }
});

test("pending remote offers are bounded per connection and retired with their generation", async () => {
  const source = new SessionLiveSource();
  const options = { source, remote: true, send: () => true, read: async () => batch() };
  const client = new SessionLiveConnection(options);
  const other = new SessionLiveConnection(options);
  try {
    const offer = await client.request(subscribe, params);
    if ("error" in offer) throw Error(offer.error.message);
    const queue = Array.from({ length: 63 }, () => client.request(subscribe, params));
    const overflow = await client.request(subscribe, params);
    const independent = await other.request(subscribe, params);
    if ("error" in independent) throw Error(independent.error.message);
    independent.delivered();
    client.close();
    expect(overflow).toMatchObject({ error: { code: -32012 } });
    for (const reply of await Promise.all(queue))
      expect(reply).toMatchObject({ error: { code: -32010 } });
    const fresh = await client.request(subscribe, params);
    if ("error" in fresh) throw Error(fresh.error.message);
    offer.delivered();
    fresh.delivered();
    fresh.cancel();
    expect(client.has(params.sessionId)).toBe(true);
    expect(other.has(params.sessionId)).toBe(true);
  } finally {
    client.close();
    other.close();
  }
});

function taskFixture(remote: boolean) {
  const source = new SessionLiveSource();
  const hash = "a".repeat(64);
  const { sessionId } = params;
  let identity: string | undefined;
  let authorized = true;
  const removed = Promise.withResolvers<void>();
  const statuses: LiveStatus[] = [];
  const publish = (event: object) => source.publish(sessionId, event);
  const journal = (next = "journal") => {
    identity = next;
    publish({
      type: "output_checkpoint",
      outputCursor: Buffer.from(JSON.stringify({ identity, hash })).toString("base64url"),
    });
  };
  const task = { id: "worker", kind: "subagent" } as const;
  const tasks = (active = true) =>
    publish({ type: "runtime_background_tasks", tasks: active ? [task] : [], waiting: active });
  const pending = {
    questions: [{ requestId: "q", itemId: "question", turnId: "t" }],
    approvals: [],
  };
  const connect = () =>
    new SessionLiveConnection({
      source,
      remote,
      relay: remote,
      async read(p) {
        if (identity && p.incarnation === "empty")
          throw new DirectoryError(sessionDirectoryChanged, "changed");
        return {
          ...batch(),
          identity,
          hash,
          watermark: identity ? 2 : 0,
          turns: [],
          status: { sessionId: p.sessionId, runState: identity ? "running" : "idle", pending },
          assertCurrent() {
            if (!authorized) throw new DirectoryError(sessionAccessRevoked, "denied");
          },
        };
      },
      send(n) {
        if (n.method === "session-v2/session/status")
          statuses.push(sessionStatus.parse(n.params.status));
        if (n.method === "session-v2/session/unsubscribed" && n.params.reason === "removed")
          removed.resolve();
        return true;
      },
    });
  const offer = async (client: SessionLiveConnection, id = sessionId) => {
    const result = await client.request(subscribe, {
      ...params,
      sessionId: id,
      incarnation: identity ? "stream" : "empty",
    });
    if ("error" in result || !("subscriptionId" in result.result)) throw Error("No offer");
    return { ...result, id: result.result.subscriptionId };
  };
  return {
    source,
    connect,
    offer,
    journal,
    publish,
    tasks,
    task,
    pending,
    statuses,
    removed: removed.promise,
    deny() {
      authorized = false;
    },
  };
}

const replacement = { id: "replacement", kind: "subagent" } as const;
const settle = (remote: boolean) =>
  (remote ? sessionItemLimits.relayDeltaMs : sessionItemLimits.localDeltaMs) * 2;
function delta(type: "text_delta" | "thinking_delta" | "tool_use_args_delta", text: string) {
  return type === "tool_use_args_delta"
    ? { type, runId: "run", toolCallId: "call", args: { value: text } }
    : { type, runId: "run", text };
}
/** Exceeds exactly one bound: 1 MiB of pending bytes or 4096 pending frames. */
function overflow(
  f: ReturnType<typeof taskFixture>,
  type: Parameters<typeof delta>[0],
  limit: "bytes" | "frames",
) {
  const text = limit === "bytes" ? "中".repeat(16 * 1024) : "x";
  const size = Buffer.byteLength(JSON.stringify(delta(type, text)));
  const count =
    limit === "bytes"
      ? Math.floor(sessionItemLimits.pageBytes / size) + 1
      : sessionItemLimits.notificationBacklog + 1;
  if (limit === "bytes") expect(count).toBeLessThan(sessionItemLimits.notificationBacklog);
  else expect(size * count).toBeLessThan(sessionItemLimits.pageBytes);
  for (let i = 0; i < count; i++) {
    expect(f.source.tail(params.sessionId)?.lost).toBeUndefined();
    f.publish(delta(type, text));
  }
}

for (const remote of [false, true]) {
  test("early tasks survive empty journal retirement, remote=" + remote, async () => {
    const f = taskFixture(remote);
    const client = f.connect();
    try {
      (await f.offer(client)).delivered();
      f.journal();
      f.tasks();
      await f.removed;
      expect(client.has(params.sessionId)).toBe(false);
      (await f.offer(client)).delivered();
      expect(f.statuses).toEqual([
        { sessionId: params.sessionId, runState: "idle", pending: f.pending },
        {
          sessionId: params.sessionId,
          runState: "running",
          pending: f.pending,
          backgroundTasks: [f.task],
        },
      ]);
    } finally {
      client.close();
    }
  });

  test("only active tasks survive a listener gap, remote=" + remote, async () => {
    const f = taskFixture(remote);
    const a = f.connect(),
      b = f.connect();
    try {
      f.journal();
      f.tasks();
      const first = await f.offer(a);
      first.delivered();
      (await f.offer(b)).delivered();
      a.close();
      f.publish({
        type: "runtime_background_terminals",
        terminals: [{ processId: "terminal", pid: 123 }],
      });
      f.publish({ type: "text_delta", text: "uncommitted" });
      b.close();
      expect(f.source.tail(params.sessionId)).toMatchObject({ events: [], lost: true });
      const c = f.connect();
      try {
        (await f.offer(c)).cancel();
        expect(f.statuses).toHaveLength(2);
        const next = await f.offer(c);
        next.delivered();
        next.delivered();
        expect(f.statuses).toHaveLength(3);
        expect(f.statuses[2]).toEqual(f.statuses[0]);
        expect(f.statuses[2]?.backgroundTasks).toEqual([f.task]);
        await c.request("session-v2/sessions/unsubscribe", {
          hostId: params.hostId,
          subscriptionId: next.id,
        });
        (await f.offer(c)).delivered();
        expect(f.statuses[3]?.backgroundTasks).toEqual([f.task]);
      } finally {
        c.close();
      }
    } finally {
      a.close();
      b.close();
    }
  });
  for (const end of ["finished", "revoked", "exit", "replacement", "other", "denied", "unbound"]) {
    test("task snapshot is unavailable after " + end + ", remote=" + remote, async () => {
      const f = taskFixture(remote);
      const client = f.connect();
      try {
        if (end !== "unbound") f.journal();
        f.tasks();
        if (end === "finished") f.tasks(false);
        if (end === "revoked") f.source.revoke(params.sessionId);
        if (end === "exit") f.source.workerExited();
        if (end === "replacement") f.journal("other");
        const reply = await f.offer(client, end === "other" ? "other" : params.sessionId);
        if (end === "denied") f.deny();
        reply.delivered();
        if (end === "denied") expect(f.statuses).toEqual([]);
        else {
          expect(f.statuses).toHaveLength(1);
          expect(f.statuses[0]?.backgroundTasks ?? []).toEqual([]);
        }
      } finally {
        client.close();
      }
    });
  }

  for (const type of ["text_delta", "thinking_delta", "tool_use_args_delta"] as const)
    for (const limit of ["bytes", "frames"] as const)
      test(`a ${limit} overflow of ${type} keeps verified tasks, remote=${remote}`, async () => {
        const f = taskFixture(remote);
        const { sessionId } = params;
        const a = f.connect(),
          b = f.connect();
        try {
          f.journal();
          // The producer deduplicates an unchanged snapshot, so this is its only copy.
          f.tasks();
          (await f.offer(a)).delivered();
          overflow(f, type, limit);
          expect(f.source.tail(sessionId)).toMatchObject({ events: [], bytes: 0, lost: true });
          f.publish(delta(type, "after"));
          expect(f.source.tail(sessionId)?.events).toEqual([]);
          (await f.offer(b)).delivered();
          await Bun.sleep(settle(remote));
          // Both the subscription that saw the overflow and a new one hold the task.
          expect(f.statuses).toHaveLength(2);
          for (const status of f.statuses) expect(status.backgroundTasks).toEqual([f.task]);
          a.close();
          b.close();
          const c = f.connect();
          try {
            (await f.offer(c)).delivered();
            expect(f.statuses[2]?.backgroundTasks).toEqual([f.task]);
            // The next cursor of the same journal ends the gap in speculative text.
            f.journal();
            expect(f.source.tail(sessionId)?.lost).toBeUndefined();
            f.publish(delta(type, "resumed"));
            expect(f.source.tail(sessionId)?.events).toHaveLength(1);
            await Bun.sleep(settle(remote));
            expect(f.statuses).toHaveLength(3);
          } finally {
            c.close();
          }
        } finally {
          a.close();
          b.close();
        }
      });

  for (const end of ["finished", "changed", "revoked", "exit", "replacement", "gap"] as const)
    test("after an overflow, " + end + " still updates tasks, remote=" + remote, async () => {
      const f = taskFixture(remote);
      const client = f.connect();
      try {
        f.journal();
        f.tasks();
        overflow(f, "text_delta", "bytes");
        if (end === "finished") f.tasks(false);
        if (end === "changed")
          f.publish({ type: "runtime_background_tasks", tasks: [replacement], waiting: true });
        if (end === "revoked") f.source.revoke(params.sessionId);
        if (end === "exit") f.source.workerExited();
        if (end === "replacement") f.journal("other");
        if (end === "gap") f.publish({ type: "output_checkpoint", outputRecovery: "incomplete" });
        (await f.offer(client)).delivered();
        expect(f.statuses).toHaveLength(1);
        expect(f.statuses[0]?.backgroundTasks ?? []).toEqual(
          end === "changed" ? [replacement] : [],
        );
      } finally {
        client.close();
      }
    });
}
