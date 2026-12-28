import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundWaitRef } from "../../runtime/background-wait.js";

import {
  NotificationQueue,
  notificationItemToStreamEvent,
  type NotificationQueuePersistence,
  type ResultEnvelopeDraft,
} from "./agent-notifications.js";

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "codeshell-notification-queue-"));
  tempRoots.push(root);
  return root;
}

function persistence(root: string): NotificationQueuePersistence {
  return {
    fileForSession: (sessionId) => join(root, sessionId, "pending-notifications.json"),
    listSessionIds: () =>
      readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
  };
}

function result(workId = "worker", sequenceSource = "child"): ResultEnvelopeDraft {
  return {
    kind: "result",
    from: { sessionId: sequenceSource, agentId: workId, authority: "agent" },
    to: { sessionId: "parent", agentId: "brain", authority: "agent" },
    delivery: "idle-drain",
    payload: {
      workId,
      description: "inspect",
      status: "completed",
      workKind: "agent",
      finalText: "done",
      finishedAt: 100,
    },
  };
}

it("bounds persisted observation receipts without draining them or dropping legacy deliveries", () => {
  const root = tempRoot();
  const queue = new NotificationQueue();
  queue.attachPersistence(persistence(root));
  const legacy = queue.enqueue(result());
  const references: string[] = [];
  for (let index = 0; index < 65; index++) {
    const id = `shell-${index}`;
    const workRef = backgroundWaitRef("shell", id, {});
    references.push(workRef);
    queue.enqueue(
      {
        agentId: id,
        workRef,
        delivery: "observe-only",
        workKind: "shell",
        status: "completed",
        description: "observed",
        enqueuedAt: 100 + index,
      },
      "parent",
    );
  }
  const restarted = new NotificationQueue();
  restarted.attachPersistence(persistence(root));
  expect(restarted.restorePersistedSessions()).toEqual(["parent"]);
  expect(restarted.getSnapshot("parent")).toHaveLength(65);
  expect(restarted.observedResult("parent", references[0]!)).toBeUndefined();
  expect(restarted.observedResult("parent", references.at(-1)!)).toBeDefined();
  const claim = restarted.claimResults("parent");
  expect(claim?.results).toEqual([legacy!]);
  expect(claim?.acknowledge()).toBe(true);
  expect(restarted.drainAll("parent")).toEqual([]);
  expect(restarted.getSnapshot("parent")).toHaveLength(64);
  expect(restarted.hasPendingDelivery("parent")).toBe(false);
});

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("NotificationQueue persistence", () => {
  it("reserves original identities durably until acknowledgement and restores once in order", () => {
    const root = tempRoot();
    const queue = new NotificationQueue();
    queue.attachPersistence(persistence(root));
    const original = queue.enqueue(result("first"))!;
    const claim = queue.claimResults("parent")!;
    expect(claim.results).toEqual([original]);
    expect(queue.getSnapshot("parent")).toEqual([]);
    const arriving = queue.enqueue(result("second"))!;
    expect(queue.claimResults("parent")).toBeUndefined();
    const restarted = new NotificationQueue();
    restarted.attachPersistence(persistence(root));
    expect(restarted.getSnapshot("parent").map((item) => item.id)).toEqual([
      original.id,
      arriving.id,
    ]);
    expect(claim.restore()).toBe(1);
    expect(claim.restore()).toBe(0);
    expect(claim.acknowledge()).toBe(false);
    expect(queue.getSnapshot("parent")).toEqual([original, arriving]);
    const retry = queue.claimResults("parent")!;
    expect(retry.acknowledge()).toBe(true);
    expect(retry.acknowledge()).toBe(false);
    expect(retry.restore()).toBe(0);
    const afterAcceptance = new NotificationQueue();
    afterAcceptance.attachPersistence(persistence(root));
    expect(afterAcceptance.getSnapshot("parent")).toEqual([]);
  });

  it.each([false, true])("reset(all=%s) fences delayed acknowledgement and restore", (all) => {
    const root = tempRoot();
    const queue = new NotificationQueue();
    queue.attachPersistence(persistence(root));
    queue.enqueue(result("old"));
    const old = queue.claimResults("parent")!;
    queue.reset(all ? undefined : "parent");
    const successor = queue.enqueue(result("successor"))!;
    const current = queue.claimResults("parent")!;
    expect(old.restore()).toBe(0);
    expect(old.acknowledge()).toBe(false);
    expect(current.results).toEqual([successor]);
    expect(current.restore()).toBe(1);
    const restarted = new NotificationQueue();
    restarted.attachPersistence(persistence(root));
    expect(restarted.getSnapshot("parent").map((item) => item.id)).toEqual([successor.id]);
  });

  it.each([{ signal: "SIGTERM" }, { signal: "SIGKILL" }, { exitCode: 1 }])(
    "preserves failed shell metadata through restart and stream conversion: %j",
    (exit) => {
      const root = tempRoot();
      const first = new NotificationQueue();
      first.attachPersistence(persistence(root));
      first.enqueue(
        {
          agentId: "shell-result",
          description: "Background shell exited",
          status: "failed",
          workKind: "shell",
          command: "python3 server.py",
          cwd: "/workspace/project",
          error: "process exited",
          enqueuedAt: 100,
          ...exit,
        },
        "parent",
      );

      const restarted = new NotificationQueue();
      restarted.attachPersistence(persistence(root));
      const [restored] = restarted.getSnapshot("parent");
      if (restored?.kind !== "result") throw new Error("missing restored shell result");
      expect(restored.payload).toMatchObject({
        status: "failed",
        cwd: "/workspace/project",
        ...exit,
      });
      expect(restored.signal).toBe(exit.signal);
      expect(restored.exitCode).toBe(exit.exitCode);
      expect(notificationItemToStreamEvent(restored)).toMatchObject({
        type: "background_agent_completed",
        status: "failed",
        workKind: "shell",
        command: "python3 server.py",
        cwd: "/workspace/project",
        ...exit,
      });
    },
  );

  it.each([{ signal: 15 }, { exitCode: "1" }, { exitCode: -1 }, { exitCode: 0.5 }])(
    "quarantines invalid shell exit metadata: %j",
    (invalidExit) => {
      const root = tempRoot();
      const queue = new NotificationQueue();
      queue.attachPersistence(persistence(root));
      const original = queue.enqueue(result())!;
      const directory = join(root, "parent");
      const file = join(directory, "pending-notifications.json");
      writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 1,
          results: [{ ...original, payload: { ...original.payload, ...invalidExit } }],
        }),
      );

      const restarted = new NotificationQueue();
      restarted.attachPersistence(persistence(root));
      expect(restarted.getSnapshot("parent")).toEqual([]);
      expect(readdirSync(directory).some((name) => name.endsWith(".corrupt"))).toBe(true);
    },
  );

  it("restores terminal results after restart with aliases and sequence state", () => {
    const root = tempRoot();
    const first = new NotificationQueue();
    first.attachPersistence(persistence(root));
    const original = first.enqueue(result())!;

    const restarted = new NotificationQueue();
    restarted.attachPersistence(persistence(root));
    const snapshot = restarted.getSnapshot("parent");
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({ id: original.id, kind: "result", sequence: 1 });

    const drained = restarted.drainAll("parent");
    expect(drained[0]!.finalText).toBe("done");
    expect(drained[0]!.description).toBe("inspect");

    const next = restarted.enqueue(result())!;
    expect(next.sequence).toBe(2);
  });

  it("quarantines malformed state without throwing or inventing results", () => {
    const root = tempRoot();
    const sessionDir = join(root, "parent");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "pending-notifications.json"), '{"schemaVersion":1,"results":[');

    const queue = new NotificationQueue();
    queue.attachPersistence(persistence(root));
    expect(queue.getSnapshot("parent")).toHaveLength(0);
    expect(readdirSync(sessionDir).some((name) => name.endsWith(".corrupt"))).toBe(true);
  });

  it("persists drain and restore as mailbox commits", () => {
    const root = tempRoot();
    const queue = new NotificationQueue();
    queue.attachPersistence(persistence(root));
    const envelope = queue.enqueue(result())!;
    const file = join(root, "parent", "pending-notifications.json");

    const drained = queue.drainAll("parent");
    expect(drained).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, "utf8")).results).toEqual([]);

    expect(queue.restoreResults("parent", drained)).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8")).results).toEqual([
      expect.objectContaining({ id: envelope.id }),
    ]);
  });

  it("startup inventory returns only sessions with pending results", () => {
    const root = tempRoot();
    const first = new NotificationQueue();
    first.attachPersistence(persistence(root));
    first.enqueue(result());
    first.enqueue({
      kind: "progress",
      from: { sessionId: "child", agentId: "worker", authority: "agent" },
      to: { sessionId: "progress-only", authority: "system" },
      delivery: "observe-only",
      payload: {
        phase: "model",
        tokens: { prompt: 1, completion: 0, total: 1 },
        summary: "working",
        observedAt: 1,
      },
    });

    const restarted = new NotificationQueue();
    restarted.attachPersistence(persistence(root));
    expect(restarted.restorePersistedSessions()).toEqual(["parent"]);
  });

  it("merges writers that both observed a missing mailbox", () => {
    const root = tempRoot();
    const first = new NotificationQueue();
    const second = new NotificationQueue();
    first.attachPersistence(persistence(root));
    second.attachPersistence(persistence(root));

    // Both processes cache the initial missing state before either commits.
    expect(first.getSnapshot("parent")).toEqual([]);
    expect(second.getSnapshot("parent")).toEqual([]);
    const left = first.enqueue(result("left", "child-left"))!;
    const right = second.enqueue(result("right", "child-right"))!;

    const file = join(root, "parent", "pending-notifications.json");
    expect(
      JSON.parse(readFileSync(file, "utf8")).results.map((row: { id: string }) => row.id),
    ).toEqual([left.id, right.id]);
  });

  it("applies concurrent-style drain and enqueue as id mutations", () => {
    const root = tempRoot();
    const first = new NotificationQueue();
    first.attachPersistence(persistence(root));
    const consumed = first.enqueue(result("consumed"))!;

    const second = new NotificationQueue();
    second.attachPersistence(persistence(root));
    expect(second.getSnapshot("parent")).toHaveLength(1);
    expect(first.drainAll("parent").map((row) => row.id)).toEqual([consumed.id]);
    const retained = second.enqueue(result("retained", "other-child"))!;

    const file = join(root, "parent", "pending-notifications.json");
    expect(
      JSON.parse(readFileSync(file, "utf8")).results.map((row: { id: string }) => row.id),
    ).toEqual([retained.id]);
  });
});

describe("external provenance persistence", () => {
  const provenance = {
    schemaVersion: 1,
    cli: "codex",
    observedAt: 123,
    capture: "completion",
    files: [
      {
        path: "a.ts",
        absolutePath: "/work/a.ts",
        presence: "present",
        versionStatus: "recorded",
        contentRef: {
          kind: "git-blob",
          commit: "a".repeat(40),
          blob: "b".repeat(40),
          repoPath: "a.ts",
          worktreePath: "/work",
          linkedWorktree: true,
          branch: "fixture",
          repositoryId: "c".repeat(64),
        },
      },
    ],
  } as const;
  it("preserves legacy enqueue → persistence → reload → alias → completion event", () => {
    const root = tempRoot();
    const first = new NotificationQueue();
    first.attachPersistence(persistence(root));
    first.enqueue(
      {
        agentId: "external",
        description: "done",
        status: "completed",
        workKind: "cc",
        changedFiles: ["a.ts"],
        changedFilesProvenance: provenance as any,
        enqueuedAt: 123,
      },
      "parent",
    );
    const restarted = new NotificationQueue();
    restarted.attachPersistence(persistence(root));
    const [entry] = restarted.getSnapshot("parent");
    expect(entry?.changedFilesProvenance).toEqual(provenance);
    expect(notificationItemToStreamEvent(entry as any).changedFilesProvenance).toEqual(provenance);
  });
  it("strips corrupt provenance without discarding the live or persisted result", () => {
    const root = tempRoot();
    const first = new NotificationQueue();
    first.attachPersistence(persistence(root));
    const draft = result();
    (draft.payload as any).changedFilesProvenance = { ...provenance, schemaVersion: 9 };
    const entry = first.enqueue(draft)!;
    expect(entry.payload).not.toHaveProperty("changedFilesProvenance");
    const file = join(root, "parent/pending-notifications.json");
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        results: [{ ...entry, payload: { ...entry.payload, changedFilesProvenance: "broken" } }],
      }),
    );
    const restarted = new NotificationQueue();
    restarted.attachPersistence(persistence(root));
    expect(restarted.getSnapshot("parent")).toHaveLength(1);
    expect(restarted.getSnapshot("parent")[0]?.payload).not.toHaveProperty(
      "changedFilesProvenance",
    );
    restarted.enqueue(result("second"));
    expect(JSON.parse(readFileSync(file, "utf8")).results[0].payload).not.toHaveProperty(
      "changedFilesProvenance",
    );
  });
});

it("two owners cannot deliver the same persisted result even with stale snapshots", () => {
  const disk = persistence(tempRoot());
  const one = new NotificationQueue();
  const two = new NotificationQueue();
  one.attachPersistence(disk);
  two.attachPersistence(disk);
  const item = one.enqueue(result())!;
  two.restorePersistedSessions();
  const claim = one.claimResults("parent")!;
  expect(two.claimResults("parent")).toBeUndefined();
  expect(claim.restore()).toBe(1);
  const accepted = two.claimResults("parent")!;
  expect(accepted.results.map((row) => row.id)).toEqual([item.id]);
  expect(accepted.acknowledge()).toBe(true);
  expect(one.claimResults("parent")).toBeUndefined();
  expect(one.hasWakeableResults("parent")).toBe(false);
});

it.each([true, false])("recovers a dead writer with assistant receipt = %s", (answered) => {
  const root = tempRoot();
  const disk = persistence(root);
  const queue = new NotificationQueue();
  queue.attachPersistence(disk);
  const item = queue.enqueue(result())!;
  expect(queue.claimResults("parent")).toBeDefined();
  const file = disk.fileForSession("parent")!;
  const pending = JSON.parse(readFileSync(file, "utf8"));
  pending.results[0].claimedBy.process = { pid: process.pid, at: 1, start: "previous-boot" };
  writeFileSync(file, JSON.stringify(pending));
  const input = {
    type: "message",
    turnNumber: 1,
    data: { role: "user", injected: true, backgroundResultIds: [item.id] },
  };
  const output = {
    type: "message",
    turnNumber: answered ? 1 : 2,
    data: { role: "assistant", content: "done" },
  };
  writeFileSync(
    join(root, "parent", "transcript.jsonl"),
    [input, output].map((row) => JSON.stringify(row)).join("\n"),
  );
  const restarted = new NotificationQueue();
  restarted.attachPersistence(disk);
  expect(restarted.drainAll("parent").map((row) => row.id)).toEqual(answered ? [] : [item.id]);
  expect(JSON.parse(readFileSync(file, "utf8")).results).toEqual([]);
});

it("retries an acknowledged result without deleting arrivals during the write failure", async () => {
  const root = tempRoot();
  const disk = persistence(root);
  const queue = new NotificationQueue();
  queue.attachPersistence(disk);
  queue.enqueue(result("first"));
  const claim = queue.claimResults("parent")!;
  const file = disk.fileForSession("parent")!;
  const content = readFileSync(file);
  rmSync(file);
  mkdirSync(file);
  try {
    expect(claim.acknowledge()).toBe(true);
  } finally {
    rmSync(file, { recursive: true });
    writeFileSync(file, content);
  }
  const later = queue.enqueue(result("later"))!;
  const deadline = Date.now() + 3000;
  const remaining = () =>
    JSON.parse(readFileSync(file, "utf8")).results.map((row: { id: string }) => row.id);
  while (remaining().length > 1 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(remaining()).toEqual([later.id]);
});
