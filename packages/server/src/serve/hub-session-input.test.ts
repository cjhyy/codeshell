import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { createHubSessionInput, isHubSessionMethod } from "./hub-session-input.js";

const MiB = 1024 * 1024;

type Run = {
  params: Record<string, unknown>;
  workerParams: {
    sessionInputToken: string;
    workspaceContext: { projectId: string; sessionMainRootId: string };
  };
  finish(rejection?: string): { receipt: { status: string; turnId?: string } };
};

/** Real Hub handler and SQLite ledger; the Worker is replaced by synthetic durable rows. */
function hub() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-hub-input-"));
  const workspace = join(root, "workspace");
  const dataDir = join(root, "data");
  mkdirSync(workspace);
  const sessions = new SessionManager(join(root, "sessions"));
  const handler = createHubSessionInput(dataDir, workspace, "hub-project", sessions);
  if (!handler) throw new Error("SQLite is required for Hub input");
  const call = (method: string, params: unknown) =>
    handler.handle(method, params, "synthetic") as any;
  const hello = call("initialize", {
    sessionVersions: [2],
    inputReceipts: true,
    ordinaryInput: true,
  });
  const hostId: string = hello.result.hostId;
  const key = (sessionId: string, name: string) => ({
    hostId,
    projectId: "hub-project",
    sessionId,
    operationId: `op-${name}`,
    inputId: `in-${name}`,
  });
  const submit = (sessionId: string, name: string) =>
    call("session-v2/sessions/submitInput", {
      ...key(sessionId, name),
      channel: "native",
      input: { task: name, displayText: name },
    });
  const receipt = (sessionId: string, name: string) =>
    call("session-v2/sessions/getInputReceipt", key(sessionId, name)).result;
  return { root, workspace, sessions, handler, submit, receipt };
}

test("Hub accepts exact protocol names and only offers ordinary input with receipts", () => {
  for (const method of ["initialize", "serve/sessionOutputPage", ...Object.keys(sessionV3)])
    expect(isHubSessionMethod(method)).toBe(true);
  for (const method of ["session-v2/unknown", "session-v2/resolve/", "toString", ["initialize"]])
    expect(isHubSessionMethod(method)).toBe(false);
  const h = hub();
  try {
    for (const sessionVersions of [[3], [2, 3], [3, 2]]) {
      const hello = h.handler.handle(
        "initialize",
        { sessionVersions, ordinaryInput: true },
        "synthetic",
      );
      expect(hello).toHaveProperty("result");
      if (!hello || !("result" in hello)) throw Error("Missing initialize reply");
      expect(sessionV3.initialize.result.parse(hello.result).capabilities).toEqual({
        methods: ["session-v2/projects/list"],
        maxTurnsPage: 100,
        maxItemsPage: 200,
        push: false,
      });
    }
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

function userRow(name: string, token: string) {
  return (
    JSON.stringify({
      id: `turn-${name}`,
      type: "message",
      data: {
        role: "user",
        content: name,
        clientMessageId: `in-${name}`,
        sessionInputToken: token,
      },
    }) + "\n"
  );
}

function pad(file: string, bytes: number) {
  const lines: string[] = [];
  let size = statSync(file).size;
  for (let i = 0; size < bytes; i++) {
    const line = `{"id":"pad-${size}-${i}","type":"message","data":{"role":"assistant","content":"${"x".repeat(16 * 1024)}"}}\n`;
    lines.push(line);
    size += line.length;
  }
  appendFileSync(file, lines.join(""));
}

test("a registered Hub Session over 16 MiB confirms its durable input and dedupes resubmission", () => {
  const h = hub();
  try {
    const sessionId = "hub-large-chat";
    // First input creates the Session through the Hub's own reservation.
    const first = h.submit(sessionId, "a").run as Run;
    expect(first.finish().receipt.status).toBe("unknown");
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl");
    appendFileSync(transcript, userRow("a", sessionInputToken));
    expect(h.receipt(sessionId, "a")).toMatchObject({ status: "accepted", turnId: "turn-a" });

    pad(transcript, 17 * MiB);
    const second = h.submit(sessionId, "b").run as Run;
    expect(second).toBeDefined();
    expect(second.finish().receipt.status).toBe("unknown");
    appendFileSync(transcript, userRow("b", second.workerParams.sessionInputToken));
    // Output after the row pushes the record further past any whole-file bound.
    pad(transcript, 18 * MiB);
    expect(h.receipt(sessionId, "b")).toMatchObject({ status: "accepted", turnId: "turn-b" });
    // The same identifiers settle from the stored receipt and never dispatch again.
    const again = h.submit(sessionId, "b");
    expect(again.run).toBeUndefined();
    expect(again.result.receipt).toMatchObject({ status: "accepted", turnId: "turn-b" });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub input whose row is absent stays unknown and is never redispatched", () => {
  const h = hub();
  try {
    const sessionId = "hub-unknown-chat";
    const first = h.submit(sessionId, "a").run as Run;
    first.finish();
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl");
    appendFileSync(transcript, userRow("a", sessionInputToken));
    expect(h.receipt(sessionId, "a").status).toBe("accepted");
    const second = h.submit(sessionId, "b").run as Run;
    second.finish();
    appendFileSync(transcript, userRow("b", "not-the-reserved-token"));
    expect(h.receipt(sessionId, "b").status).toBe("unknown");
    const again = h.submit(sessionId, "b");
    expect(again.run).toBeUndefined();
    expect(again.result.receipt.status).toBe("unknown");
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub input whose suffix outgrew the scan window stays unknown, even if its row exists", () => {
  const h = hub();
  try {
    const sessionId = "hub-long-suffix-chat";
    const first = h.submit(sessionId, "a").run as Run;
    first.finish();
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl");
    appendFileSync(transcript, userRow("a", sessionInputToken));
    expect(h.receipt(sessionId, "a").status).toBe("accepted");
    const second = h.submit(sessionId, "b").run as Run;
    second.finish();
    const offset = statSync(transcript).size;
    appendFileSync(transcript, userRow("b", second.workerParams.sessionInputToken));
    // Uniqueness of turn-b cannot be decided without reading the whole suffix.
    pad(transcript, offset + 17 * MiB);
    appendFileSync(transcript, userRow("b", second.workerParams.sessionInputToken));
    expect(h.receipt(sessionId, "b").status).toBe("unknown");
    const again = h.submit(sessionId, "b");
    expect(again.run).toBeUndefined();
    expect(again.result.receipt.status).toBe("unknown");
    // The earlier, already confirmed input keeps its stored receipt.
    expect(h.receipt(sessionId, "a")).toMatchObject({ status: "accepted", turnId: "turn-a" });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});
