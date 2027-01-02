// Cloud project runtime over the Hub's v3 session protocol. Old scenarios are
// mapped in docs/todo/session-v2-step6-test-migration/CloudProjectRuntime.test.md.
import { describe, expect, test } from "bun:test";
import { CloudProjectRuntime, cloudSessionUiId } from "./CloudProjectRuntime";
import {
  binding,
  cloudHub,
  deferred,
  delta,
  done,
  pause,
  settle,
  tool,
  result,
  user,
} from "../test-utils/cloudHub.fixture";

type Hub = ReturnType<typeof cloudHub>;
const ui = (id: string) => cloudSessionUiId(binding.id, id);
const row = (sessionId: string, extra: Record<string, unknown> = {}) => ({
  sessionId,
  title: sessionId,
  startedAt: 1,
  lastActiveAt: 2,
  ...extra,
});

async function connected(hub: Hub) {
  const runtime = new CloudProjectRuntime(binding, hub.api);
  await runtime.connect();
  await settle();
  return runtime;
}
async function selected(hub: Hub, id = "session-alpha") {
  if (!hub.frames[id]) hub.register(id);
  hub.rows([row(id)]);
  const runtime = await connected(hub);
  runtime.selectSession(ui(id));
  await settle();
  return runtime;
}
const texts = (runtime: CloudProjectRuntime) =>
  (runtime.getSnapshot().client.current?.state.items ?? [])
    .filter((item) => !item.parentItemId)
    .map((item) => ("text" in item && item.text ? `${item.type}:${item.text.text}` : item.type));
const runs = (hub: Hub) =>
  hub.calls.filter((call) => call.method === "session-v2/sessions/submitInput");
const rejected = (kind: string, code?: number) =>
  Object.assign(new Error(kind), { kind, ...(code !== undefined ? { code } : {}) });
/** The Hub's proof that it registered nothing. */
const refused = () => Object.assign(rejected("response", -32000), { delivery: "not_sent" });

describe("cloud project runtime on the Hub's v3 reads", () => {
  test("shows the Hub's items for a listed Session under scoped UI ids", async () => {
    const hub = cloudHub({
      "session-alpha": [
        user("Existing question", "old-input"),
        delta("Existing answer"),
        done("Existing answer"),
      ],
    });
    const runtime = await selected(hub);
    const snapshot = runtime.getSnapshot();
    expect(snapshot.error).toBe("");
    expect(snapshot.sessions[0]!.id).toBe("cloud:binding-one:session-alpha");
    expect(snapshot.viewing).toBe(true);
    expect(texts(runtime)).toEqual([
      "userMessage:Existing question",
      "agentMessage:Existing answer",
    ]);
    runtime.disconnect();
  });

  test("live output comes only from the bound socket's notices for the selected Session", async () => {
    const hub = cloudHub({ "session-alpha": [user("Question", "q1")] });
    const runtime = await selected(hub);
    hub.status("session-alpha", "running");
    hub.event("session-v2/item/updated", { subscriptionId: "foreign", n: 1 }, { link: 99 });
    hub.event("agent/streamEvent", {
      sessionId: "session-alpha",
      event: { type: "text_delta", text: "WRONG" },
    });
    hub.append("session-alpha", [delta("Cloud answer")]);
    await settle();
    expect(texts(runtime)).toContain("agentMessage:Cloud answer");
    expect(JSON.stringify(runtime.getSnapshot().client.current?.state.items)).not.toContain(
      "WRONG",
    );
    expect(runtime.getSnapshot().busy).toBe(true);
    hub.append("session-alpha", [done("Cloud answer")]);
    hub.status("session-alpha", "idle");
    await settle();
    expect(runtime.getSnapshot().busy).toBe(false);
    runtime.disconnect();
  });

  test("send submits one native input without run options and shows the input until the Hub has it", async () => {
    const hub = cloudHub();
    const runtime = await connected(hub);
    runtime.setDraft("hello");
    const send = runtime.send("hello");
    await settle();
    const call = runs(hub)[0]!;
    expect(call.params).toEqual({
      hostId: "host",
      projectId: "p",
      sessionId: runtime.getSnapshot().remoteSessionId,
      inputId: expect.any(String),
      operationId: expect.any(String),
      channel: "work",
      input: { task: "hello", displayText: "hello" },
    });
    expect(call.link).toBe(hub.link);
    expect(runtime.getSnapshot().pendingSubmission?.text).toBe("hello");
    expect(runtime.getSnapshot().draft).toBe("");
    const id = runtime.getSnapshot().remoteSessionId!;
    hub.register(id, [user("hello", String(call.params.inputId))]);
    hub.rows([row(id)]);
    hub.accept(0);
    await send;
    await settle();
    expect(runtime.getSnapshot().pendingSubmission).toBeNull();
    expect(texts(runtime)).toEqual(["userMessage:hello"]);
    runtime.disconnect();
  });

  test("a reconnect is a new transport: the client re-reads and drops the old socket's notices", async () => {
    const hub = cloudHub({ "session-alpha": [user("Before", "b1")] });
    const runtime = await selected(hub);
    const before = hub.calls.length;
    hub.reconnect();
    await settle();
    // The new socket negotiates again and re-reads the selected Session.
    const after = hub.calls.slice(before).map((call) => call.method);
    expect(after).toContain("initialize");
    expect(after).toContain("session-v2/sessions/subscribe");
    hub.event("session-v2/item/updated", { subscriptionId: "sub1", n: 99 }, { link: 1 });
    hub.append("session-alpha", [delta("After reconnect")]);
    await settle();
    expect(texts(runtime)).toContain("agentMessage:After reconnect");
    expect(runtime.getSnapshot().historyFailed).toBe(false);
    runtime.disconnect();
  });

  test("a late open for the previous Session cannot replace the next one", async () => {
    const hub = cloudHub({
      "session-alpha": [user("STALE", "a")],
      "session-beta": [user("Beta", "b")],
    });
    const gate = deferred();
    hub.hold("session-v2/sessions/open", "session-alpha", gate.promise);
    hub.rows([row("session-alpha"), row("session-beta")]);
    const runtime = await connected(hub);
    runtime.selectSession(ui("session-alpha"));
    await pause();
    runtime.selectSession(ui("session-beta"));
    await settle();
    gate.resolve(undefined);
    await settle();
    expect(runtime.getSnapshot().remoteSessionId).toBe("session-beta");
    expect(texts(runtime)).toEqual(["userMessage:Beta"]);
    runtime.disconnect();
  });

  test("approvals and model questions use the remote request authority, never local approval", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    hub.event("agent/approvalRequest", {
      sessionId: "other",
      requestId: "other-approval",
      request: { toolName: "Bash", args: {} },
    });
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
    hub.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "approval",
      request: { toolName: "Bash", args: { command: "pwd" } },
    });
    expect(hub.calls.filter((call) => call.method === "agent/approve")).toHaveLength(0);
    await runtime.approve("approval", true);
    expect(hub.calls.find((call) => call.method === "agent/approve")?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "approval",
      decision: { approved: true },
    });
    hub.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "ask",
      request: {
        toolName: "__ask_user__",
        args: { question: "Choose", options: [{ label: "Yes", description: "Continue" }] },
      },
    });
    expect(runtime.getSnapshot().questions).toContainEqual(
      expect.objectContaining({ kind: "ask_user", requestId: "ask", question: "Choose" }),
    );
    await runtime.approve("ask", true, "Yes");
    // The answered question leaves the approval channel; the Hub's history item records it.
    expect(runtime.getSnapshot().questions).toEqual([]);
    expect(hub.calls.filter((call) => call.method === "agent/approve").at(-1)?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "ask",
      decision: { approved: true, answer: "Yes" },
    });
    runtime.disconnect();
  });

  test("pre-connect approval snapshots are kept; a stale completion cannot touch another Session", async () => {
    const hub = cloudHub({ "session-alpha": [], "session-beta": [] });
    hub.rows([row("session-alpha"), row("session-beta")]);
    const connect = hub.api.connect;
    hub.api.connect = async (input) => {
      const connection = await connect(input);
      hub.event(
        "serve/approvalSnapshot",
        {
          approvals: [
            {
              sessionId: "session-alpha",
              requestId: "early-approval",
              request: { toolName: "Bash", args: { command: "pwd" } },
            },
          ],
        },
        { connectionId: connection.connectionId },
      );
      return connection;
    };
    const runtime = await connected(hub);
    runtime.selectSession(ui("session-alpha"));
    await settle();
    expect(runtime.getSnapshot().pendingApproval?.requestId).toBe("early-approval");
    const approval = deferred();
    const request = hub.api.request;
    hub.api.request = (input) =>
      input.method === "agent/approve" ? (approval.promise as never) : request(input);
    const pending = runtime.approve("early-approval", false, undefined, "wrong target");
    runtime.selectSession(ui("session-beta"));
    await settle();
    approval.reject(new Error("expired"));
    await pending;
    expect(runtime.getSnapshot().remoteSessionId).toBe("session-beta");
    expect(runtime.getSnapshot().error).toBe("");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
    runtime.disconnect();
  });

  test("an answer without a reply is not offered again until the Hub says it still waits", async () => {
    const hub = cloudHub({ "session-alpha": [] });
    hub.rows([row("session-alpha")]);
    const runtime = await connected(hub);
    runtime.selectSession(ui("session-alpha"));
    await settle();
    const approval = {
      sessionId: "session-alpha",
      requestId: "a",
      request: { toolName: "Bash", args: { command: "pwd" } },
    };
    hub.event("agent/approvalRequest", approval);
    const request = hub.api.request;
    let answers = 0;
    hub.api.request = (input) => {
      if (input.method !== "agent/approve") return request(input);
      answers++;
      return Promise.reject(rejected("transport"));
    };
    const version = runtime.getSnapshot().approvalVersion;
    let ended: unknown;
    void runtime.approve("a", true).then(
      () => (ended = "handled"),
      () => (ended = "offered"),
    );
    await settle();
    // Gone from the Hub's list without a record yet: on its way, so stay locked.
    expect(ended).toBeUndefined();
    expect(runtime.getSnapshot().approvalVersion).toBe(version);
    hub.event("serve/approvalSnapshot", { approvals: [approval] });
    await settle();
    expect(ended).toBe("offered");
    expect(runtime.getSnapshot().approvalVersion).toBe(version + 1);

    ended = undefined;
    void runtime.approve("a", true).then(() => (ended = "handled"));
    await settle();
    hub.event("agent/approvalResolved", { sessionId: "session-alpha", requestId: "a" });
    await settle();
    expect(ended).toBe("handled");
    expect(runtime.getSnapshot()).toMatchObject({ pendingApproval: null, error: "" });
    expect(answers).toBe(2);
    runtime.disconnect();
  });

  test("a failed v3 read blocks send until a successful reload", async () => {
    const hub = cloudHub({ "session-alpha": [user("Saved", "s1")] });
    hub.fail("session-v2/sessions/open", "session-alpha", rejected("response", -32603));
    const runtime = await selected(hub);
    expect(runtime.getSnapshot().historyFailed).toBe(true);
    runtime.setDraft("preserve on history failure");
    await runtime.send("preserve on history failure");
    expect(runs(hub)).toHaveLength(0);
    expect(runtime.getSnapshot().draft).toBe("preserve on history failure");
    hub.fail("session-v2/sessions/open", "session-alpha");
    await runtime.refresh();
    await settle();
    expect(runtime.getSnapshot().historyFailed).toBe(false);
    expect(texts(runtime)).toEqual(["userMessage:Saved"]);
    runtime.disconnect();
  });

  test("a lost acknowledgment is never resent; the Hub's user item with its id settles it", async () => {
    const hub = cloudHub();
    const runtime = await connected(hub);
    const send = runtime.send("execute once");
    await settle();
    const id = runtime.getSnapshot().remoteSessionId!;
    const clientMessageId = String(runs(hub)[0]!.params.inputId);
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    expect(runtime.getSnapshot().busy).toBe(true);
    expect(runtime.getSnapshot().uncertain).toBe(true);
    hub.register(id, [user("execute once", clientMessageId), delta("ran"), done("ran")]);
    hub.rows([row(id)]);
    await runtime.reconnect();
    await settle();
    expect(runs(hub)).toHaveLength(1);
    expect(runtime.getSnapshot().busy).toBe(false);
    expect(runtime.getSnapshot().draft).toBe("");
    expect(texts(runtime)).toEqual(["userMessage:execute once", "agentMessage:ran"]);
    runtime.disconnect();
  });

  test("a certain rejection restores the input; an uncertain one only after the Hub shows it absent", async () => {
    const hub = cloudHub();
    const runtime = await connected(hub);
    runtime.setDraft("restore me");
    const first = runtime.send("restore me");
    await settle();
    hub.runs[0]!.reject(refused());
    await first;
    expect(runtime.getSnapshot().draft).toBe("restore me");
    expect(runtime.getSnapshot().pendingSubmission).toBeNull();
    const second = runtime.send("restore me");
    await settle();
    const id = runtime.getSnapshot().remoteSessionId!;
    hub.drop();
    hub.runs[1]!.reject(rejected("transport"));
    await second;
    expect(runtime.getSnapshot().draft).toBe("");
    // The Hub registered the Session but has no input with this id, and it is idle.
    hub.register(id, []);
    hub.rows([row(id)]);
    await runtime.reconnect();
    await settle();
    expect(runtime.getSnapshot().draft).toBe("restore me");
    expect(runtime.getSnapshot().busy).toBe(false);
    runtime.disconnect();
  });

  test("rejected text and files stay recoverable beside a newer draft", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    runtime.setDraft("original request");
    await runtime.addFiles([new File(["attachment"], "original.txt", { type: "text/plain" })]);
    const originalUploads = runtime.getSnapshot().uploads;
    const send = runtime.send("original request");
    await settle();
    runtime.setDraft("new follow-up");
    hub.runs[0]!.reject(refused());
    await send;
    const snapshot = runtime.getSnapshot();
    expect(snapshot.draft).toBe("new follow-up");
    expect(snapshot.failedSubmissions).toEqual([
      { clientMessageId: expect.any(String), text: "original request", uploads: originalUploads },
    ]);
    runtime.restoreFailedSubmission(snapshot.failedSubmissions[0]!.clientMessageId);
    expect(runtime.getSnapshot().draft).toBe("original request\n\nnew follow-up");
    expect(runtime.getSnapshot().uploads).toEqual(originalUploads);
    expect(runtime.getSnapshot().failedSubmissions).toEqual([]);
    expect(runs(hub)).toHaveLength(1);
    runtime.disconnect();
  });

  test("restoring a rejected upload never drops files to fit the composer limit", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    let next = 0;
    hub.api.upload = async (input) => ({
      id: `upload-${++next}`,
      name: input.name,
      mimeType: input.mimeType,
      size: input.bytes.length,
    });
    await runtime.addFiles([new File(["old"], "original.txt")]);
    const send = runtime.send("original request");
    await settle();
    runtime.setDraft("new draft");
    hub.runs[0]!.reject(refused());
    await send;
    await runtime.addFiles(Array.from({ length: 16 }, (_, i) => new File(["new"], `new-${i}.txt`)));
    const id = runtime.getSnapshot().failedSubmissions[0]!.clientMessageId;
    runtime.restoreFailedSubmission(id);
    expect(runtime.getSnapshot().failedSubmissions).toHaveLength(1);
    expect(runtime.getSnapshot().uploads).toHaveLength(16);
    expect(runtime.getSnapshot().draft).toBe("new draft");
    runtime.removeUpload(runtime.getSnapshot().uploads[0]!.id);
    runtime.restoreFailedSubmission(id);
    expect(runtime.getSnapshot().failedSubmissions).toEqual([]);
    expect(runtime.getSnapshot().uploads).toHaveLength(16);
    expect(runtime.getSnapshot().uploads[0]?.name).toBe("original.txt");
    runtime.disconnect();
  });

  test("an offscreen rejection restores its own Session and keeps a newer draft there", async () => {
    const hub = cloudHub({ "session-alpha": [], "session-beta": [] });
    hub.rows([row("session-alpha"), row("session-beta")]);
    const runtime = await connected(hub);
    runtime.selectSession(ui("session-alpha"));
    await settle();
    runtime.setDraft("original request");
    const send = runtime.send("original request");
    await settle();
    runtime.setDraft("alpha follow-up");
    runtime.selectSession(ui("session-beta"));
    await settle();
    runtime.setDraft("beta draft");
    hub.runs[0]!.reject(refused());
    await send;
    expect(runtime.getSnapshot().draft).toBe("beta draft");
    expect(runtime.getSnapshot().failedSubmissions).toEqual([]);
    runtime.selectSession(ui("session-alpha"));
    await settle();
    expect(runtime.getSnapshot().draft).toBe("alpha follow-up");
    expect(runtime.getSnapshot().failedSubmissions[0]?.text).toBe("original request");
    runtime.disconnect();
  });

  test("an offscreen new Session rejected before the Hub lists it stays listed with its input", async () => {
    const hub = cloudHub();
    const runtime = await connected(hub);
    runtime.setDraft("new session request");
    const send = runtime.send("new session request");
    await settle();
    const originalId = runtime.getSnapshot().activeSessionId!;
    runtime.newSession();
    runtime.setDraft("unrelated draft");
    hub.runs[0]!.reject(refused());
    await send;
    await runtime.refresh();
    expect(runtime.getSnapshot().sessions.map((session) => session.id)).toContain(originalId);
    expect(runtime.getSnapshot().draft).toBe("unrelated draft");
    runtime.selectSession(originalId);
    await settle();
    expect(runtime.getSnapshot().draft).toBe("new session request");
    runtime.disconnect();
  });

  test("an uncertain input absent from the Hub keeps both the text and a newer draft", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    const send = runtime.send("uncertain request");
    await settle();
    runtime.setDraft("newer draft");
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    hub.reconnect();
    await settle();
    expect(runtime.getSnapshot().draft).toBe("newer draft");
    expect(runtime.getSnapshot().failedSubmissions[0]?.text).toBe("uncertain request");
    runtime.disconnect();
  });

  test("the refresh after a send keeps the next message's in-flight upload", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    runtime.setDraft("first message");
    const sending = runtime.send("first message");
    await settle();
    const list = deferred<unknown[]>();
    hub.api.listSessions = () => list.promise as never;
    hub.accept(0);
    await pause();
    const remoteUpload = deferred<any>();
    hub.api.upload = () => remoteUpload.promise;
    const uploading = runtime.addFiles([new File(["next file"], "next.txt")]);
    await pause();
    expect(runtime.getSnapshot().uploading).toBe(true);
    list.resolve([row("session-alpha")]);
    await sending;
    expect(runtime.getSnapshot().uploading).toBe(true);
    const uploaded = { id: "next-file", name: "next.txt", mimeType: "text/plain", size: 9 };
    remoteUpload.resolve(uploaded);
    await uploading;
    expect(runtime.getSnapshot().uploading).toBe(false);
    expect(runtime.getSnapshot().uploads).toEqual([uploaded]);
    const next = runtime.send("next message");
    await settle();
    expect(runs(hub)[1]?.params.input.uploadIds).toEqual(["next-file"]);
    hub.accept(1);
    await next;
    runtime.disconnect();
  });

  test("a manual refresh re-reads the selected Session and keeps it selected", async () => {
    const hub = cloudHub({ "session-alpha": [user("Old", "o1")] });
    const runtime = await selected(hub);
    hub.frames["session-alpha"]!.push(delta("Newest history"), done("Newest history"));
    await runtime.refresh();
    await settle();
    expect(runtime.getSnapshot().remoteSessionId).toBe("session-alpha");
    expect(texts(runtime)).toContain("agentMessage:Newest history");
    expect(runtime.getSnapshot().loading).toBe(false);
    runtime.disconnect();
  });

  test("an automatic reconnect retires an interrupted upload and ignores its late completion", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    const first = deferred<any>();
    const second = deferred<any>();
    let uploads = 0;
    hub.api.upload = () => (++uploads === 1 ? first.promise : second.promise);
    const oldUpload = runtime.addFiles([new File(["old"], "old.txt")]);
    await pause();
    expect(runtime.getSnapshot().uploading).toBe(true);
    hub.drop();
    expect(runtime.getSnapshot().uploading).toBe(false);
    hub.reconnect();
    await settle();
    const freshUpload = runtime.addFiles([new File(["new"], "new.txt")]);
    await pause();
    first.resolve({ id: "old", name: "old.txt", mimeType: "text/plain", size: 3 });
    await oldUpload;
    expect(runtime.getSnapshot().uploading).toBe(true);
    expect(runtime.getSnapshot().uploads).toEqual([]);
    second.resolve({ id: "new", name: "new.txt", mimeType: "text/plain", size: 3 });
    await freshUpload;
    expect(runtime.getSnapshot().uploading).toBe(false);
    expect(runtime.getSnapshot().uploads.map((upload) => upload.id)).toEqual(["new"]);
    runtime.disconnect();
  });

  test("stop names the running turn and waits for the Hub's status", async () => {
    const hub = cloudHub({ "session-alpha": [user("running", "r1")] });
    const runtime = await selected(hub);
    hub.status("session-alpha", "running");
    await settle();
    const turnId = runtime.getSnapshot().client.current!.state.turns.at(-1)!.turnId;
    await runtime.stop();
    const stops = () => hub.calls.filter((c) => c.method === "session-v2/sessions/control");
    expect(stops().map((c) => c.params)).toEqual([
      {
        hostId: "host",
        sessionId: "session-alpha",
        action: { kind: "stop", expectedRunId: turnId },
      },
    ]);
    expect(runtime.getSnapshot()).toMatchObject({ busy: true, error: "" });
    // The Hub that cannot confirm the stop is reported, never assumed to have stopped.
    hub.handlers["session-v2/sessions/control"] = () => ({
      kind: "completed",
      value: { ok: true },
    });
    await runtime.stop();
    expect(runtime.getSnapshot()).toMatchObject({
      busy: true,
      error: expect.stringContaining("未能确认停止"),
    });
    hub.append("session-alpha", [done("end")]);
    hub.status("session-alpha", "idle");
    await settle();
    expect(runtime.getSnapshot().busy).toBe(false);
    // Nothing runs any more: a late click must not reach whatever starts next.
    await runtime.stop();
    expect(stops()).toHaveLength(2);
    runtime.disconnect();
  });

  test("reconnecting keeps the selected Session's draft and upload identity", async () => {
    const hub = cloudHub();
    const runtime = await connected(hub);
    runtime.setDraft("unsent");
    await runtime.addFiles([new File(["remote bytes"], "note.txt", { type: "text/plain" })]);
    const id = runtime.getSnapshot().remoteSessionId;
    expect(runtime.getSnapshot().uploads[0]).toEqual({
      id: "upload-0001",
      name: "note.txt",
      mimeType: expect.stringContaining("text/plain"),
      size: 12,
    });
    runtime.disconnect();
    await runtime.connect();
    expect(runtime.getSnapshot().remoteSessionId).toBe(id);
    expect(runtime.getSnapshot().draft).toBe("unsent");
    expect(runtime.getSnapshot().uploads).toHaveLength(1);
    runtime.disconnect();
  });

  test("the Hub's items fold tools and replies into one Session view", async () => {
    const hub = cloudHub({
      "session-alpha": [
        user("Read the file", "u1"),
        tool("t1"),
        result("t1", "contents"),
        delta("Done reading"),
        done("Done reading"),
      ],
    });
    const runtime = await selected(hub);
    expect(texts(runtime)).toEqual([
      "userMessage:Read the file",
      "toolCall",
      "agentMessage:Done reading",
    ]);
    runtime.disconnect();
  });

  test("a model question carries its deadline, keeps waiting remotely and records a skip", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    const expiresAt = Date.now() + 90_000;
    hub.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "q",
      expiresAt,
      request: {
        toolName: "__ask_user__",
        args: {
          question: "Which page?",
          skippable: true,
          keepWaitable: true,
          options: [{ label: "Review", description: "page", recommended: true }],
        },
      },
    });
    expect(runtime.getSnapshot().questions).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        requestId: "q",
        expiresAt,
        keepWaitable: true,
        skippable: true,
        options: [{ label: "Review", description: "page", recommended: true }],
      }),
    );
    await runtime.keepWaiting("q");
    expect(hub.calls.find((call) => call.method === "agent/approvalKeepWaiting")?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "q",
    });
    hub.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "q",
      request: { toolName: "__ask_user__", args: { question: "Which page?", skippable: true } },
    });
    expect(runtime.getSnapshot().questions).toContainEqual(
      expect.objectContaining({ requestId: "q", expiresAt: undefined, keepWaitable: false }),
    );
    await runtime.approve("q", false, undefined, undefined, "已跳过");
    expect(hub.calls.filter((call) => call.method === "agent/approve").at(-1)?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "q",
      decision: { approved: false },
    });
    expect(runtime.getSnapshot().questions).toEqual([]);
    runtime.disconnect();
  });
});

describe("a running Session read through v3", () => {
  test("a spectator sees the Hub's items as they are published and can send after the run", async () => {
    const hub = cloudHub({ "session-alpha": [user("question", "c1"), delta("saved step")] });
    hub.register("session-alpha", [user("question", "c1"), delta("saved step")]);
    hub.rows([row("session-alpha")]);
    const runtime = await connected(hub);
    hub.status("session-alpha", "running");
    runtime.selectSession(ui("session-alpha"));
    await settle();
    expect(runtime.getSnapshot().historyFailed).toBe(false);
    expect(runtime.getSnapshot().busy).toBe(true);
    expect(texts(runtime)).toEqual(["userMessage:question", "agentMessage:saved step"]);
    runtime.setDraft("not yet");
    await runtime.send("not yet");
    expect(runs(hub)).toHaveLength(0);
    expect(runtime.getSnapshot().draft).toBe("not yet");
    hub.append("session-alpha", [done("saved step"), delta("final answer"), done("final answer")]);
    hub.status("session-alpha", "idle");
    await settle();
    expect(runtime.getSnapshot().busy).toBe(false);
    expect(texts(runtime)).toEqual([
      "userMessage:question",
      "agentMessage:saved step",
      "agentMessage:final answer",
    ]);
    void runtime.send("now");
    await pause();
    expect(runs(hub)).toHaveLength(1);
    hub.accept(0);
    await settle();
    runtime.disconnect();
  });

  test("another Session's status neither re-reads nor touches the selected one", async () => {
    const hub = cloudHub({ "session-alpha": [user("question", "c1")], "session-beta": [] });
    const runtime = await selected(hub);
    const opens = hub.count("session-v2/sessions/open");
    hub.status("session-beta", "idle");
    hub.event("serve/sessionStatus", { sessionId: "session-beta", running: false });
    await settle();
    expect(hub.count("session-v2/sessions/open")).toBe(opens);
    expect(texts(runtime)).toEqual(["userMessage:question"]);
    runtime.disconnect();
  });

  test("a Session the Hub refuses to open fails closed without another source", async () => {
    const hub = cloudHub();
    hub.rows([row("unregistered")]);
    const runtime = await connected(hub);
    runtime.selectSession(ui("unregistered"));
    await settle();
    expect(runtime.getSnapshot().historyFailed).toBe(true);
    expect(runtime.getSnapshot().viewing).toBe(false);
    expect(hub.calls.some((call) => call.method === "agent/query")).toBe(false);
    runtime.disconnect();
  });
});

describe("one Session from the Web workbench and the desktop", () => {
  test("a Session first written in the Web continues here with files and reconnects without resending", async () => {
    const hub = cloudHub({ "web-chat": [user("from the web", "w1"), done("web answer")] });
    hub.rows([row("web-chat", { inputProtocol: "session-v2" })]);
    const runtime = await connected(hub);
    runtime.selectSession(ui("web-chat"));
    await settle();
    await runtime.addFiles([new File(["x"], "later.txt", { type: "text/plain" })]);
    const sending = runtime.send("continue from desktop");
    await settle();
    expect(runs(hub)).toHaveLength(1);
    expect(runs(hub)[0]!.params).toMatchObject({
      sessionId: "web-chat",
      input: { task: "continue from desktop", uploadIds: ["upload-0001"] },
    });
    expect(runtime.getSnapshot()).toMatchObject({
      pendingInView: true,
      pendingSubmission: { uploads: [{ name: "later.txt" }] },
    });
    hub.accept(0);
    await sending;
    await settle();
    hub.reconnect();
    await settle();
    expect(texts(runtime)).toEqual([
      "userMessage:from the web",
      "agentMessage:web answer",
      "userMessage:continue from desktop",
    ]);
    expect(runs(hub)).toHaveLength(1);
    expect(runtime.getSnapshot()).toMatchObject({
      pendingSubmission: null,
      uncertain: false,
      draft: "",
    });
    runtime.disconnect();
  });

  test("a Hub without the session input protocol keeps the draft and is never sent an old command", async () => {
    const hub = cloudHub({ "session-alpha": [] });
    const hello = hub.handlers.initialize!;
    hub.handlers.initialize = (params) => hello({ ...params, ordinaryInput: undefined });
    const runtime = await selected(hub);
    runtime.setDraft("keep me");
    await runtime.send("keep me");
    await runtime.addFiles([new File(["x"], "later.txt", { type: "text/plain" })]);
    expect(runtime.getSnapshot()).toMatchObject({
      inputUnavailable: true,
      draft: "keep me",
      uploads: [],
      busy: false,
    });
    expect(
      hub.calls.every((c) => c.method === "initialize" || c.method.startsWith("session-v2/")),
    ).toBe(true);
    runtime.disconnect();
  });

  test("the model belongs to the Session and a new conversation follows the Hub", async () => {
    const hub = cloudHub({ "session-alpha": [] });
    const runtime = await connected(hub);
    await runtime.setModel("other");
    expect(hub.count("session-v2/sessions/updateSettings")).toBe(0);
    hub.rows([row("session-alpha")]);
    await runtime.refresh();
    runtime.selectSession(ui("session-alpha"));
    await settle();
    await runtime.setModel("other");
    await settle();
    expect(
      hub.calls.find((c) => c.method === "session-v2/sessions/updateSettings")?.params,
    ).toMatchObject({
      sessionId: "session-alpha",
      model: "other",
      effort: null,
    });
    expect(runtime.getSnapshot().model).toBe("other");
    runtime.newSession();
    expect(runtime.getSnapshot().model).toBeNull();
    runtime.disconnect();
  });

  test("the Hub's refusal gives the message back with its reason", async () => {
    const hub = cloudHub();
    const runtime = await selected(hub);
    const sending = runtime.send("refused");
    await settle();
    hub.runs[0]!.resolve({
      receipt: hub.receipt(0, { status: "rejected", message: "会话已归档" }),
    });
    await sending;
    expect(runtime.getSnapshot()).toMatchObject({
      draft: "refused",
      error: "会话已归档",
      busy: false,
    });
    runtime.disconnect();
  });
});

test("a disconnected idle view is not proof a listed Session missed the input", async () => {
  const hub = cloudHub();
  const runtime = await selected(hub);
  try {
    runtime.setDraft("only once");
    const send = runtime.send("only once");
    await settle();
    const key = String(runs(hub)[0]!.params.inputId);
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    expect(runtime.getSnapshot().draft).toBe("");
    expect(runtime.getSnapshot().uncertain).toBe(true);
    hub.register("session-alpha", [user("only once", key), done("complete")]);
    hub.reconnect();
    await settle();
    expect(runtime.getSnapshot().draft).toBe("");
    expect(runtime.getSnapshot().uncertain).toBe(false);
    expect(runs(hub)).toHaveLength(1);
  } finally {
    runtime.disconnect();
  }
});

test("an older page can contain a lost cloud input absent from the latest page", async () => {
  const hub = cloudHub();
  const runtime = await connected(hub);
  try {
    const send = runtime.send("only once");
    await settle();
    const id = runtime.getSnapshot().remoteSessionId!;
    const key = String(runs(hub)[0]!.params.inputId);
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    hub.register(id, [
      user("only once", key),
      done("completed"),
      { ...user("later", "later-input"), runId: "later" },
      done("another turn", { runId: "later" }),
    ]);
    hub.rows([row(id)]);
    hub.receipt(0);
    const open = hub.handlers["session-v2/sessions/open"]!;
    hub.handlers["session-v2/sessions/open"] = (params) => {
      const page = open(params) as { turns: unknown[] };
      return { ...page, turns: page.turns.slice(0, 1), backwardsCursor: "earlier" };
    };
    hub.handlers["session-v2/turns/list"] = (params) => {
      const page = open(params) as { turns: unknown[] };
      return { data: page.turns.slice(1) };
    };
    await runtime.reconnect();
    await settle();
    const view = runtime.getSnapshot().client.current!;
    expect(view.state.hasOlder).toBe(true);
    expect(runtime.getSnapshot()).toMatchObject({ draft: "", uncertain: false, busy: false });
    await view.older();
    await settle();
    expect(texts(runtime)).toContain("userMessage:only once");
    expect(runtime.getSnapshot().uncertain).toBe(false);
    expect(runtime.getSnapshot().draft).toBe("");
    expect(runs(hub)).toHaveLength(1);
  } finally {
    runtime.disconnect();
  }
});

test("an unconfirmed receipt keeps the message uncertain until the Hub settles it", async () => {
  const hub = cloudHub();
  const runtime = await selected(hub);
  try {
    const send = runtime.send("only once");
    await settle();
    hub.receipt(0, { status: "unknown" });
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    hub.reconnect();
    await settle();
    expect(runtime.getSnapshot()).toMatchObject({ draft: "", uncertain: true, busy: true });
    // Another device's run ends here; the Hub still cannot say, and nothing is resent.
    hub.status("session-alpha", "running");
    await settle();
    hub.status("session-alpha", "idle");
    await settle();
    expect(runtime.getSnapshot()).toMatchObject({ draft: "", uncertain: true });
    hub.receipt(0);
    await runtime.refresh();
    await settle();
    expect(runtime.getSnapshot()).toMatchObject({ draft: "", uncertain: false, busy: false });
    expect(runs(hub)).toHaveLength(1);
  } finally {
    runtime.disconnect();
  }
});

test("a missing receipt on the socket that is still sending proves nothing", async () => {
  const hub = cloudHub();
  const runtime = await selected(hub);
  try {
    const send = runtime.send("slow");
    await settle();
    hub.runs[0]!.reject(rejected("timeout"));
    await send;
    await settle();
    expect(runtime.getSnapshot()).toMatchObject({ draft: "", uncertain: true });
    hub.accept(0);
    await settle();
    expect(runtime.getSnapshot()).toMatchObject({ draft: "", uncertain: false, busy: false });
  } finally {
    runtime.disconnect();
  }
});

test("a reply that says the Hub failed is settled by its receipt", async () => {
  const hub = cloudHub();
  const runtime = await selected(hub);
  try {
    const send = runtime.send("hub failed");
    await settle();
    hub.runs[0]!.reject(rejected("response", -32000));
    await send;
    await settle();
    expect(runtime.getSnapshot()).toMatchObject({
      draft: "hub failed",
      uncertain: false,
      busy: false,
    });
    expect(runtime.getSnapshot().client.current!.state.optimistic).toEqual([]);
  } finally {
    runtime.disconnect();
  }
});

test("the receipt settles a missing input in an existing long session", async () => {
  const hub = cloudHub({ "session-alpha": [user("last input"), done("done")] });
  const open = hub.handlers["session-v2/sessions/open"]!;
  hub.handlers["session-v2/sessions/open"] = (params) => ({
    ...(open(params) as object),
    backwardsCursor: "earlier",
  });
  const runtime = await selected(hub);
  try {
    expect(runtime.getSnapshot().client.current!.state.hasOlder).toBe(true);
    const send = runtime.send("missing input");
    await settle();
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    hub.reconnect();
    await settle();
    expect(runtime.getSnapshot().draft).toBe("missing input");
    expect(runtime.getSnapshot().uncertain).toBe(false);
    expect(runs(hub)).toHaveLength(1);
  } finally {
    runtime.disconnect();
  }
});

test("returning to the unnamed cloud draft restores it until a second new conversation", async () => {
  const hub = cloudHub();
  hub.register("old");
  hub.rows([row("old")]);
  const runtime = await connected(hub);
  try {
    runtime.setDraft("unfinished");
    runtime.selectSession(ui("old"));
    await settle();
    runtime.setDraft("old session");
    runtime.newSession();
    expect(runtime.getSnapshot().draft).toBe("unfinished");
    runtime.newSession();
    expect(runtime.getSnapshot().draft).toBe("");
    runtime.selectSession(ui("old"));
    expect(runtime.getSnapshot().draft).toBe("old session");
  } finally {
    runtime.disconnect();
  }
});

for (const how of ["idle", "failed", "stream-other"] as const)
  test("recovers a missing submission with " + how, async () => {
    const hub = cloudHub({ "session-alpha": [user("earlier", "e1"), done("x")] });
    const runtime = await selected(hub);
    if (how === "failed") {
      hub.status("session-alpha", "failed");
      await settle();
    }

    const send = runtime.send("lost text");
    await settle();
    hub.drop();
    hub.runs[0]!.reject(rejected("transport"));
    await send;
    if (how === "stream-other") hub.status("session-alpha", "running");
    hub.reconnect();
    await settle();
    if (how === "stream-other") {
      hub.event("agent/streamEvent", {
        sessionId: "session-alpha",
        event: { type: "text_delta", text: "other device" },
      });
      hub.append("session-alpha", [
        { ...user("other", "o1"), runId: "o" },
        done("ok", { runId: "o" }),
      ]);
      hub.status("session-alpha", "idle");
      await settle();
      await runtime.refresh();
      await settle();
      await runtime.reconnect();
      await settle();
    }
    await runtime.refresh();
    await settle();
    const s = runtime.getSnapshot();
    runtime.disconnect();
    expect(s.draft).toBe("lost text");
    expect(s.uncertain).toBe(false);
    expect(s.busy).toBe(false);
    expect(runs(hub)).toHaveLength(1);
  });
