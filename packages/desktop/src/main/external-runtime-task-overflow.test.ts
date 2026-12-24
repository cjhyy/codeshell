import { expect, test } from "bun:test";
import { sessionItemLimits, sessionStatus } from "@cjhyy/code-shell-core/session-v2";
import { ClaudeBackgroundTasks } from "../../../coding/src/external-runtimes/claude-code/background-tasks.js";
import {
  SessionLiveConnection,
  SessionLiveSource,
} from "../../../host/src/services/session-live-subscriptions.js";

const hostId = "host";
const sessionId = "task-overflow";
const hash = "c".repeat(64);
const cursor = (identity: string) =>
  Buffer.from(JSON.stringify({ identity, hash })).toString("base64url");

/** The producer emits a snapshot only when it changes. An overflow of uncommitted
 * deltas must therefore keep the Host copy for current and later subscribers. */
for (const limit of ["bytes", "frames"] as const)
  test("an unchanged producer snapshot survives a " + limit + " overflow", async () => {
    const source = new SessionLiveSource();
    const producer = new ClaudeBackgroundTasks();
    const counts: number[][] = [];
    const publish = (event: unknown) => source.publish(sessionId, event);
    const connect = (seen: number[]) =>
      new SessionLiveConnection({
        source,
        async read(p) {
          return {
            identity: "journal",
            hash,
            scope: "registered",
            watermark: 1,
            turns: [],
            items: [],
            removed: [],
            status: {
              sessionId: p.sessionId,
              runState: "running",
              pending: { questions: [], approvals: [] },
            },
            assertCurrent() {},
          };
        },
        send(n) {
          if (n.method === "session-v2/session/status")
            seen.push(sessionStatus.parse(n.params.status).backgroundTasks?.length ?? 0);
          return true;
        },
      });
    const subscribe = async (client: SessionLiveConnection) => {
      const reply = await client.request("session-v2/sessions/subscribe", {
        hostId,
        sessionId,
        incarnation: "stream",
        since: 0,
      });
      if ("error" in reply) throw Error(reply.error.message);
      reply.delivered();
    };
    publish({ type: "output_checkpoint", outputCursor: cursor("journal") });
    const snapshot = {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "alive", task_type: "local_agent" }],
    };
    expect(producer.observe(snapshot)).toBe(true);
    publish(producer.display(true));
    const existing = connect((counts[0] = []));
    const later = connect((counts[1] = []));
    try {
      await subscribe(existing);
      const text = limit === "bytes" ? "x".repeat(64 * 1024) : "x";
      const count =
        limit === "bytes"
          ? Math.ceil(sessionItemLimits.pageBytes / text.length) + 1
          : sessionItemLimits.notificationBacklog + 1;
      for (let i = 0; i < count; i++) publish({ type: "text_delta", runId: "run", text });
      expect(source.tail(sessionId)).toMatchObject({ lost: true, events: [] });
      // Repeating the same child snapshot does not produce a second event.
      expect(producer.observe(snapshot)).toBe(true);
      expect(producer.display(true)).toBeUndefined();
      expect(producer.hasLiveBackgroundTask).toBe(true);
      await subscribe(later);
      await Bun.sleep(sessionItemLimits.localDeltaMs * 2);
      expect(counts).toEqual([[1], [1]]);
    } finally {
      existing.close();
      later.close();
    }
  });

/** The delta cache keeps at most 32 idle sessions. Evicting one must not end a
 * task its journal still reports, and an evicted session must not revive a
 * task its journal has since ended, replaced or lost. */
function evictionFixture() {
  const source = new SessionLiveSource();
  const producer = new ClaudeBackgroundTasks();
  const identities = new Map<string, string>();
  const publish = (id: string, event: unknown) => source.publish(id, event);
  const checkpoint = (id: string, identity: string, at = hash) => {
    identities.set(id, identity);
    publish(id, {
      type: "output_checkpoint",
      outputCursor: Buffer.from(JSON.stringify({ identity, hash: at })).toString("base64url"),
    });
  };
  const snapshot = (tasks: { task_id: string; task_type: string }[]) => {
    expect(producer.observe({ type: "system", subtype: "background_tasks_changed", tasks })).toBe(
      true,
    );
    return producer.display(true);
  };
  const connect = (seen: string[][] = []) => ({
    seen,
    client: new SessionLiveConnection({
      source,
      async read(p) {
        return {
          identity: identities.get(p.sessionId),
          hash,
          scope: "registered",
          watermark: 1,
          turns: [],
          items: [],
          removed: [],
          status: {
            sessionId: p.sessionId,
            runState: "running",
            pending: { questions: [], approvals: [] },
          },
          assertCurrent() {},
        };
      },
      send(n) {
        if (n.method === "session-v2/session/status")
          seen.push(sessionStatus.parse(n.params.status).backgroundTasks?.map((t) => t.id) ?? []);
        return true;
      },
    }),
  });
  const subscribe = async (client: SessionLiveConnection, id: string) => {
    const reply = await client.request("session-v2/sessions/subscribe", {
      hostId,
      sessionId: id,
      incarnation: "stream",
      since: 0,
    });
    if ("error" in reply || !("subscriptionId" in reply.result)) throw Error("No subscription");
    reply.delivered();
    return reply.result.subscriptionId;
  };
  /** The tasks a new subscription of `id` sees. */
  const late = async (id = sessionId) => {
    const { client, seen } = connect();
    try {
      await subscribe(client, id);
      expect(seen).toHaveLength(1);
      return seen[0];
    } finally {
      client.close();
    }
  };
  /** Other sessions complete one after another, each read once. */
  const others = async (count: number, keep: SessionLiveConnection[] = []) => {
    for (let i = 0; i < count; i++) {
      const id = "other-" + i;
      checkpoint(id, "other-journal-" + i);
      publish(id, { type: "turn_complete", runId: "run-" + i });
      if (keep.length) await subscribe(keep[0]!, id);
      else expect(await late(id)).toEqual([]);
    }
  };
  return { source, producer, checkpoint, snapshot, publish, connect, subscribe, late, others };
}

for (const count of [32, 96])
  for (const mode of ["late", "switch", "checkpoint", "multiple"] as const)
    test(`a running task survives ${count} other journals (${mode})`, async () => {
      const f = evictionFixture();
      const task = { task_id: "original", task_type: "local_agent" };
      const a = f.connect(),
        b = f.connect();
      try {
        f.checkpoint(sessionId, "primary");
        if (mode !== "late") await f.subscribe(a.client, sessionId);
        if (mode === "multiple") await f.subscribe(b.client, sessionId);
        f.publish(sessionId, f.snapshot([task]));
        a.client.close();
        if (mode === "multiple") expect(await f.late()).toEqual(["original"]);
        b.client.close();
        await f.others(count);
        // Completed sessions without tasks do not accumulate in the cache.
        if (count > 32) expect(f.source.tail("other-0")).toBeUndefined();
        expect(f.snapshot([task])).toBeUndefined();
        expect(f.producer.hasLiveBackgroundTask).toBe(true);
        if (mode === "checkpoint") f.checkpoint(sessionId, "primary", "f".repeat(64));
        expect(await f.late()).toEqual(["original"]);
        // Restoring the task state does not restore a speculative suffix.
        if (mode !== "checkpoint") expect(f.source.tail(sessionId)?.lost).toBe(true);
        f.publish(sessionId, f.snapshot([]));
        await f.others(count);
        expect(f.source.tail(sessionId)).toBeUndefined();
        expect(await f.late()).toEqual([]);
      } finally {
        a.client.close();
        b.client.close();
      }
    });

test("with all other cached sessions subscribed, the idle running one is evicted and restored", async () => {
  const f = evictionFixture();
  const watcher = f.connect();
  try {
    f.checkpoint(sessionId, "primary");
    f.publish(sessionId, f.snapshot([{ task_id: "original", task_type: "local_agent" }]));
    await f.others(32, [watcher.client]);
    expect(f.source.tail("other-31")).toBeDefined();
    expect(await f.late()).toEqual(["original"]);
    expect(watcher.seen.every((tasks) => tasks.length === 0)).toBe(true);
  } finally {
    watcher.client.close();
  }
});

for (const end of [
  "finished",
  "replaced",
  "identity",
  "revoked",
  "gap",
  "invalid",
  "exit",
  "cursor",
] as const)
  test("an evicted session does not revive a task after " + end, async () => {
    const f = evictionFixture();
    f.checkpoint(sessionId, "primary");
    f.publish(sessionId, f.snapshot([{ task_id: "original", task_type: "local_agent" }]));
    await f.others(32);
    if (end === "finished") f.publish(sessionId, f.snapshot([]));
    if (end === "replaced")
      f.publish(sessionId, f.snapshot([{ task_id: "replacement", task_type: "local_agent" }]));
    if (end === "identity") f.checkpoint(sessionId, "other-primary");
    if (end === "revoked") f.source.revoke(sessionId);
    if (end === "gap")
      f.publish(sessionId, { type: "output_checkpoint", outputRecovery: "incomplete" });
    if (end === "invalid")
      f.publish(sessionId, { type: "runtime_background_tasks", tasks: [{ id: "", kind: "none" }] });
    if (end === "exit") f.source.workerExited();
    // A cursor that names no identity cannot prove the earlier journal.
    if (end === "cursor") f.publish(sessionId, { type: "output_checkpoint", outputCursor: "%" });
    await f.others(32);
    expect(await f.late()).toEqual(end === "replaced" ? ["replacement"] : []);
  });
