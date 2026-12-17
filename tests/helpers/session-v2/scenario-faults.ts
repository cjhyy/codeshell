import { expect } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionV3 } from "../../../packages/core/src/protocol/session-v2.js";
import { sessionV3Notifications } from "../../../packages/core/src/protocol/session-v3.js";
import { applyFoldOps } from "../../../packages/core/src/session/item-fold/index.js";
import { SessionManager } from "../../../packages/core/src/session/session-manager.js";
import { sqliteDriver } from "../../../packages/core/src/storage/driver.js";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { foldLive, normalize } from "./replay-cases.js";
import { ReplayIndex } from "./replay-index.js";
import { ReplayClient, recover } from "./replay-recovery.js";
import type { Scenario } from "./scenario-source.js";

const hostId = "fixture-host";
type Waiter = { turnId: string; itemId: string; requestId: string };

/** Test producer of the v3 wire response. Current waiters are process-local. */
function open(index: ReplayIndex, sessionId: string, approvals: Waiter[] = []) {
  return sessionV3["session-v2/sessions/open"].result.parse({
    session: {
      hostId,
      sessionId,
      projectId: "fixture",
      kind: "work",
      source: { origin: "desktop", runtime: "native" },
      title: sessionId,
      titleSource: "sessionId",
      createdAt: 0,
      lastActivityAt: 0,
      runState: approvals.length ? "waiting" : "running",
      settings: {},
      effective: {},
      pendingQuestions: 0,
      pendingApprovals: approvals.length,
    },
    incarnation: "replay",
    watermark: index.watermark(sessionId),
    turns: index.view(sessionId).turns.map(({ children: _, summary, ...row }) => ({
      ...row,
      items: summary,
      itemsView: "summary",
    })),
    pending: { approvals, questions: [] },
  });
}

function approvalRestart({ sample, trigger: { after } }: Scenario, dir: string) {
  const { sessionId, frames } = sample;
  const path = join(dir, "approval.sqlite");
  const request = frames[after - 1]!.event;
  if (request.type !== "approval_requested") throw new Error("Missing waiting approval");
  const writer = ReplayIndex.open(path);
  const waiter = {
    turnId: request.runId!,
    itemId: request.requestId,
    requestId: request.requestId,
  };
  const waiting = {
    ...waiter,
    type: "approval",
    status: "waiting",
    toolCallId: "id6",
    risk: "medium",
  };
  try {
    writer.project(sessionId, frames.slice(0, after));
    const first = open(writer, sessionId, [waiter]);
    expect(first.pending.approvals).toEqual([waiter]);
    expect(first.turns[0]!.items).toContainEqual(expect.objectContaining(waiting));
  } finally {
    writer.close();
  }
  const host = ReplayIndex.open(path);
  try {
    const restarted = open(host, sessionId);
    expect(restarted.watermark).toBe(after);
    expect(restarted.pending.approvals).toEqual([]);
    expect(restarted.turns[0]!.items).toContainEqual(expect.objectContaining(waiting));
    const expired = Object.keys(host.foldState(sessionId).approvals).filter(
      (id) => !restarted.pending.approvals.some((a) => a.requestId === id),
    );
    expect(expired).toEqual([request.requestId]);
    const client = ReplayClient.from(host, sessionId);
    expect(frames[after]).toMatchObject({
      origin: "supplement",
      event: {
        type: "approval_resolved",
        requestId: expired[0],
        decision: "expired",
        decidedBy: { kind: "host" },
      },
    });
    host.project(sessionId, [frames[after]!]);
    expect(host.foldState(sessionId).approvals).toEqual({});
    expect(open(host, sessionId).turns[0]!.items!.some((i) => i.type === "approval")).toBe(false);
    const read = (since: string | number, limit: number) => host.changes(sessionId, since, limit);
    expect(recover(client, read, { limit: 1 }).entries).toBe(1);
    expect(client.snapshot.items.id2!.manual).toMatchObject({
      status: "completed",
      decision: "expired",
      decidedBy: { kind: "host" },
    });
    host.project(sessionId, frames.slice(after + 1));
    recover(client, read, { limit: 1 });
    expect(normalize(client.view())).toEqual(normalize(foldLive(sample).view));
  } finally {
    host.close();
  }
}

function openGap({ sample, trigger: { after } }: Scenario, dir: string) {
  const { sessionId, frames } = sample;
  const index = ReplayIndex.open(join(dir, "gap.sqlite"));
  try {
    index.project(sessionId, frames.slice(0, after));
    const opened = open(index, sessionId);
    const client = ReplayClient.from(index, sessionId);
    expect(opened.turns[0]!.status).toBe("inProgress");
    index.project(sessionId, frames.slice(after));
    const subscribe = sessionV3["session-v2/sessions/subscribe"].params.parse({
      hostId,
      sessionId,
      incarnation: opened.incarnation,
      since: opened.watermark,
    });
    expect(subscribe.since).toBeLessThan(index.watermark(sessionId));
    const caught = recover(
      client,
      (since, limit) => {
        expect(since).toBe(subscribe.since);
        const page = index.changes(sessionId, since, limit);
        expect(page.items).toEqual([]);
        expect(page.turns[0]).toMatchObject({ status: "completed", endOrdinal: after + 1 });
        return page;
      },
      { limit: 1 },
    );
    expect(caught.entries).toBe(1);
    const sync = sessionV3Notifications["session-v2/synchronized"].parse({
      n: 2,
      subscriptionId: "fixture",
      watermark: client.watermark,
    });
    expect(sync.watermark).toBe(frames.length);
    expect(client.view().turns[0]!.status).toBe("completed");
  } finally {
    index.close();
  }
}

function movingPage({ sample, trigger: { after } }: Scenario, dir: string) {
  const { sessionId, frames } = sample;
  const server = ReplayIndex.open(join(dir, "moving.sqlite"));
  try {
    const client = ReplayClient.from(server, sessionId);
    server.project(sessionId, frames.slice(0, after));
    expect(server.snapshot(sessionId).items.id2!.id4).toMatchObject({
      updatedOrdinal: 5,
      status: "inProgress",
    });
    const pages: ReturnType<ReplayIndex["changes"]>[] = [];
    let advances = 0;
    const round = recover(
      client,
      (since, limit) => {
        if (pages.length) expect(since).toBe(pages.at(-1)!.next);
        const page = server.changes(sessionId, since, limit);
        pages.push(page);
        return page;
      },
      {
        limit: 1,
        beforePage: (n) => {
          if (n !== 1) return;
          expect(pages[0]!.more).toBe(true);
          expect(pages[0]!.items.map((i) => i.itemId)).toEqual(["id3"]);
          expect(client.snapshot.items.id2?.id4).toBeUndefined();
          expect(server.watermark(sessionId)).toBe(after);
          server.project(sessionId, frames.slice(after));
          advances++;
        },
      },
    );
    expect(advances).toBe(1);
    expect(round.requests).toBeGreaterThan(1);
    expect(pages.at(-1)!.more).toBe(false);
    const moved = pages
      .slice(1)
      .flatMap((p) => p.items)
      .filter((i) => i.itemId === "id4");
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      updatedOrdinal: 10,
      status: "completed",
      result: { text: "Result" },
    });
    expect(client.watermark).toBe(frames.length);
    // Deliberately no second poll.
    expect(normalize(client.view())).toEqual(normalize(foldLive(sample).view));
  } finally {
    server.close();
  }
}

function reconnect({ sample, trigger: { after } }: Scenario, dir: string) {
  const { sessionId, frames } = sample;
  const server = ReplayIndex.open(join(dir, "stream.sqlite"));
  try {
    server.project(sessionId, frames.slice(0, after));
    const client = ReplayClient.from(server, sessionId);
    const text = () =>
      client.view().turns[0]!.items.find((i) => i.type === "agentMessage")!.text.text;
    expect(client.snapshot.items.id2!["stream-uuid:block:1"]).toMatchObject({
      type: "agentMessage",
      status: "inProgress",
      source: { channel: "externalRuntime" },
    });
    const live = foldLive(sample);
    const deltas = live.steps.flat().filter((op) => op.op === "appendItem");
    expect(deltas.map((d) => [d.offset, d.delta])).toEqual([
      [0, "A🌱"],
      [3, "中"],
      [4, "Z"],
    ]);
    server.project(sessionId, [frames[after]!]); // This notification never reached the client.
    expect(text()).toBe("A🌱");
    expect(client.watermark).toBeLessThan(server.watermark(sessionId));
    const read = (since: string | number, limit: number) => server.changes(sessionId, since, limit);
    const recovered = recover(client, read, { limit: 1 });
    expect(recovered.entries).toBe(1);
    expect(text()).toBe("A🌱中");
    // The buffered notification contains one already durable chunk and a new tail.
    const overlap = { ...deltas[1]!, delta: deltas[1]!.delta + deltas[2]!.delta };
    applyFoldOps(client.snapshot, [overlap, overlap]);
    expect(text()).toBe("A🌱中Z");
    expect(client.watermark).toBe(after + 1);
    server.project(sessionId, frames.slice(after + 1));
    recover(client, read, { limit: 1 });
    expect(text()).toBe("A🌱中Z");
    expect(normalize(client.view())).toEqual(normalize(live.view));
  } finally {
    server.close();
  }
}

function lostReceipt({ sample, trigger: { after } }: Scenario, dir: string) {
  const event = sample.frames[after - 1]!.event;
  if (
    event.type !== "session_user_message" ||
    !event.sessionId ||
    !event.clientMessageId ||
    !event.runId
  )
    throw new Error("Expected a recorded admission");
  const { sessionId, clientMessageId: inputId, runId, text } = event;
  const root = join(dir, "sessions");
  const v2 = join(dir, "v2");
  const projectId = "fixture-project";
  const mainRootId = "fixture-root";
  const manager = new SessionManager(root);
  const session = manager.create(dir, "fixture", "openai", sessionId);
  manager.saveStateOrUpdateFields(session.state, {
    project: { projectId, mainRootId },
    sessionV2CreatedAt: session.state.startedAt,
  });
  const transcript = join(root, sessionId, "transcript.jsonl");
  writeFileSync(transcript, "");
  const original = new SessionV2Directory(v2, root);
  const key = { hostId: original.hostId, projectId, sessionId, inputId, operationId: "submit" };
  const principal = "mobile:fixture";
  const digest = "fixture-input";
  const reservations: string[] = [];
  const received: string[] = [];
  const submit = (directory: SessionV2Directory, drop: boolean) => {
    const row = directory.inputReservation(key, [mainRootId], principal, digest, true);
    if (!row || (row.kind !== "reserved" && row.kind !== "existing"))
      throw new Error("Admission rejected");
    reservations.push(row.kind);
    if (row.kind === "reserved") {
      const user = {
        role: "user",
        content: text,
        clientMessageId: inputId,
        sessionInputToken: row.token,
      };
      appendFileSync(transcript, JSON.stringify({ type: "message", id: runId, data: user }) + "\n");
    }
    const turnId =
      row.kind === "reserved"
        ? directory.confirmInputFromTranscript(key, row.token, dir)
        : row.turnId;
    expect(turnId).toBe(runId);
    if (!drop) received.push(turnId!);
    return row.token;
  };
  let token: string;
  try {
    expect(original.recover({ sessionId, projectId })).toBeTruthy();
    token = submit(original, true);
    expect(received).toEqual([]);
  } finally {
    original.close();
  }
  const db = sqliteDriver()!(join(v2, "directory.sqlite"));
  try {
    expect(db.all("SELECT operationId,inputId,turnId,token FROM session_inputs")).toEqual([
      { operationId: key.operationId, inputId, turnId: runId, token },
    ]);
  } finally {
    db.close();
  }
  const directory = new SessionV2Directory(v2, root);
  try {
    expect(directory.hostId).toBe(key.hostId);
    expect(submit(directory, false)).toBe(token);
    expect(reservations).toEqual(["reserved", "existing"]);
    expect(received).toEqual([runId]);
    expect(directory.inputReservation(key, [mainRootId], principal, "different")).toEqual({
      kind: "conflict",
    });
    const rows = readFileSync(transcript, "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!)).toMatchObject({
      id: runId,
      data: { content: text, clientMessageId: inputId },
    });
  } finally {
    directory.close();
  }
}

export const faultChecks = {
  "approval-restart": approvalRestart,
  "open-gap": openGap,
  "changes-update": movingPage,
  "text-reconnect": reconnect,
  "input-retry": lostReceipt,
};
