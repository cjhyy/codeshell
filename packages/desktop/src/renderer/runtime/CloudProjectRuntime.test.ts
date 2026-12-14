import { afterEach, describe, expect, test } from "bun:test";
import type {
  CloudEnvironmentApi,
  CloudEnvironmentEvent,
  CloudConnectionStatus,
  CloudConfiguration,
} from "../../shared/cloud-environment";
import type { CloudProjectBinding } from "../../shared/project-runtime";
import { CloudProjectRuntime, cloudSessionUiId } from "./CloudProjectRuntime";
import { hydrateCloudHistory, replayCloudTranscript } from "./cloudHistory";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../../../core/src/session/session-manager";
import {
  SessionOutputJournal,
  readOutputJournal,
} from "../../../../core/src/session/output-journal";
const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const binding: CloudProjectBinding = {
  id: "binding-one",
  localProjectId: "local-one",
  origin: "https://cloud.example.com",
  environmentId: "environment-one",
  environmentName: "Cloud",
  remoteProjectId: "project-one",
  remoteProjectName: "Existing",
  createdAt: 1,
  updatedAt: 1,
};
const configuration: CloudConfiguration = {
  workspace: { path: "/remote/repo", settingsScope: "local", skillDirectories: [] },
  defaults: {},
  connections: [],
  catalog: [],
  skills: [],
  mcpServers: [],
  restartRequired: false,
};
const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup() {
  let events: ((event: CloudEnvironmentEvent) => void) | undefined;
  let status: ((value: CloudConnectionStatus) => void) | undefined;
  let count = 0;
  let sessionRows: unknown[] = [];
  const calls: Array<{ connectionId: string; method: string; params: Record<string, unknown> }> =
    [];
  const runs: Array<ReturnType<typeof deferred>> = [];
  const details = new Map<string, unknown>();
  const runtimeApi = {
    onEvent: (callback) => {
      events = callback;
      return () => {
        events = undefined;
      };
    },
    onStatus: (callback) => {
      status = callback;
      return () => {
        status = undefined;
      };
    },
    connect: async () => ({
      connectionId: `connection-${++count}`,
      binding,
      configuration,
      generation: count,
    }),
    disconnect: async () => undefined,
    listSessions: async () => sessionRows,
    readConfiguration: async () => configuration,
    start: async () => ({ id: binding.remoteProjectId }),
    upload: async (input) => ({
      id: "upload-0001",
      name: input.name,
      mimeType: input.mimeType,
      size: input.bytes.length,
    }),
    request: async (input) => {
      calls.push(input);
      if (input.method === "agent/run") {
        const run = deferred();
        runs.push(run);
        return run.promise;
      }
      if (input.method !== "agent/query") return {};
      if (input.params.type === "output_journal") return { data: { status: "unavailable" } };
      if (input.params.type === "output_coverage")
        return { data: { unpaired: false, inputIds: [] } };
      const detail = details.get(String(input.params.sessionId));
      if (detail instanceof Promise) return detail;
      if (detail instanceof Error) throw detail;
      return { data: detail ?? { transcript: [], running: false } };
    },
  } as CloudEnvironmentApi;
  const runtime = new CloudProjectRuntime(binding, runtimeApi);
  return {
    runtime,
    calls,
    runs,
    details,
    api: runtimeApi,
    rows: (rows: unknown[]) => {
      sessionRows = rows;
    },
    event: (
      method: string,
      params: Record<string, unknown>,
      overrides: Partial<CloudEnvironmentEvent> = {},
    ) =>
      events?.({
        connectionId: runtime.getSnapshot().connectionId!,
        bindingId: binding.id,
        environmentId: binding.environmentId,
        projectId: binding.remoteProjectId,
        method,
        params,
        ...overrides,
      }),
    status: (value: "connected" | "disconnected") =>
      status?.({
        connectionId: runtime.getSnapshot().connectionId!,
        bindingId: binding.id,
        status: value,
      }),
    rawHandler: () => events,
  };
}
async function selected(f: ReturnType<typeof setup>, id = "session-alpha") {
  f.rows([
    {
      sessionId: id,
      title: "Existing cloud history",
      startedAt: 1,
      lastActiveAt: 2,
      running: false,
    },
  ]);
  await f.runtime.connect();
  f.runtime.selectSession(cloudSessionUiId(binding.id, id));
  await pause();
}

describe("native cloud project runtime", () => {
  test("projects cloud history into scoped UI IDs and keeps native reducer output", async () => {
    const f = setup();
    f.details.set("session-alpha", {
      transcript: [
        { id: "meta", type: "session_meta", data: { sessionId: "session-alpha" } },
        {
          id: "user",
          type: "message",
          data: { role: "user", content: "Existing question", clientMessageId: "old-input" },
        },
        { id: "answer", type: "message", data: { role: "assistant", content: "Existing answer" } },
      ],
      running: false,
    });
    await selected(f);
    expect(f.runtime.getSnapshot().error).toBe("");
    expect(f.runtime.getSnapshot().sessions[0].id).toBe("cloud:binding-one:session-alpha");
    expect(f.runtime.getSnapshot().state.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "user", text: "Existing question" }),
        expect.objectContaining({ kind: "assistant", text: "Existing answer" }),
      ]),
    );
    f.runtime.disconnect();
  });

  test("send streams through native reducer and rejects wrong environment/project/connection/session", async () => {
    const f = setup();
    await f.runtime.connect();
    f.runtime.setDraft("hello");
    const send = f.runtime.send("hello");
    const id = f.runtime.getSnapshot().remoteSessionId!;
    const call = f.calls.find((item) => item.method === "agent/run")!;
    expect(Object.keys(call.params).sort()).toEqual(["clientMessageId", "sessionId", "task"]);
    f.event("agent/streamEvent", { sessionId: id, event: { type: "stream_request_start" } });
    for (const overrides of [
      { connectionId: "stale" },
      { environmentId: "wrong" },
      { projectId: "wrong" },
    ])
      f.event(
        "agent/streamEvent",
        { sessionId: id, event: { type: "text_delta", text: "WRONG" } },
        overrides,
      );
    f.event("agent/streamEvent", {
      sessionId: "other",
      event: { type: "text_delta", text: "WRONG" },
    });
    f.event("agent/streamEvent", {
      sessionId: id,
      event: { type: "text_delta", text: "Cloud answer" },
    });
    expect(
      f.runtime
        .getSnapshot()
        .state.messages.some(
          (message) => message.kind === "assistant" && message.text.includes("Cloud answer"),
        ),
    ).toBe(true);
    expect(JSON.stringify(f.runtime.getSnapshot().state)).not.toContain("WRONG");
    f.runs[0].resolve({});
    await send;
    f.runtime.disconnect();
  });

  test("buffers stream during hydration and applies only notifications newer than snapshot", async () => {
    const f = setup();
    const detail = deferred();
    f.details.set("session-alpha", detail.promise);
    f.rows([{ sessionId: "session-alpha", startedAt: 1 }]);
    await f.runtime.connect();
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-alpha"));
    f.event("agent/streamEvent", {
      sessionId: "session-alpha",
      hubEpoch: "epoch",
      hubSequence: 1,
      event: { type: "text_delta", text: "duplicate" },
    });
    f.event("agent/streamEvent", {
      sessionId: "session-alpha",
      hubEpoch: "epoch",
      hubSequence: 2,
      event: { type: "text_delta", text: "new tail" },
    });
    detail.resolve({
      data: {
        transcript: [],
        streamCursor: { epoch: "epoch", sequence: 1 },
        liveStream: {
          events: [{ sequence: 1, event: { type: "stream_request_start" } }],
          truncated: false,
        },
        running: true,
      },
    });
    await pause();
    expect(JSON.stringify(f.runtime.getSnapshot().state)).toContain("new tail");
    expect(JSON.stringify(f.runtime.getSnapshot().state)).not.toContain("duplicate");
    f.runtime.disconnect();
  });

  test("a new remote stream epoch reloads authority instead of silently dropping the stream", async () => {
    const f = setup();
    f.details.set("session-alpha", {
      transcript: [],
      streamCursor: { epoch: "old-epoch", sequence: 4 },
      running: false,
    });
    await selected(f);
    f.details.set("session-alpha", {
      transcript: [
        { type: "message", data: { role: "user", content: "Recovered after worker restart" } },
      ],
      streamCursor: { epoch: "new-epoch", sequence: 1 },
      running: false,
    });
    f.event("agent/streamEvent", {
      sessionId: "session-alpha",
      hubEpoch: "new-epoch",
      hubSequence: 1,
      event: { type: "text_delta", text: "new worker output" },
    });
    await pause();
    expect(f.runtime.getSnapshot().state.messages).toContainEqual(
      expect.objectContaining({ kind: "user", text: "Recovered after worker restart" }),
    );
    expect(f.runtime.getSnapshot().historyFailed).toBe(false);
    f.runtime.disconnect();
  });

  test("stale selected-session hydration cannot replace the next session", async () => {
    const f = setup();
    const detail = deferred();
    f.details.set("session-alpha", detail.promise);
    f.rows([{ sessionId: "session-alpha" }, { sessionId: "session-beta" }]);
    await f.runtime.connect();
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-alpha"));
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-beta"));
    await pause();
    detail.resolve({
      data: {
        transcript: [{ type: "message", data: { role: "user", content: "STALE" } }],
        running: false,
      },
    });
    await pause();
    expect(f.runtime.getSnapshot().remoteSessionId).toBe("session-beta");
    expect(JSON.stringify(f.runtime.getSnapshot().state)).not.toContain("STALE");
    f.runtime.disconnect();
  });

  test("approval and AskUser use remote request authority and never local autoapproval", async () => {
    const f = setup();
    await selected(f);
    f.event("agent/approvalRequest", {
      sessionId: "other",
      requestId: "other-approval",
      request: { toolName: "Bash", args: {} },
    });
    expect(f.runtime.getSnapshot().pendingApproval).toBeNull();
    f.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "approval",
      request: { toolName: "Bash", args: { command: "pwd" } },
    });
    expect(f.calls.filter((call) => call.method === "agent/approve")).toHaveLength(0);
    await f.runtime.approve("approval", true);
    expect(f.calls.find((call) => call.method === "agent/approve")?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "approval",
      decision: { approved: true },
    });
    f.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "ask",
      request: {
        toolName: "__ask_user__",
        args: { question: "Choose", options: [{ label: "Yes", description: "Continue" }] },
      },
    });
    expect(f.runtime.getSnapshot().state.messages).toContainEqual(
      expect.objectContaining({ kind: "ask_user", requestId: "ask", question: "Choose" }),
    );
    await f.runtime.approve("ask", true, "Yes");
    expect(f.runtime.getSnapshot().state.messages).toContainEqual(
      expect.objectContaining({ kind: "ask_user", answer: "Yes" }),
    );
    f.runtime.disconnect();
  });

  test("pre-connect approval snapshots are retained and stale approval completions cannot affect another session", async () => {
    const f = setup();
    f.rows([{ sessionId: "session-alpha" }, { sessionId: "session-beta" }]);
    f.api.connect = async () => {
      f.event(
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
        { connectionId: "early-connection" },
      );
      return { connectionId: "early-connection", binding, configuration, generation: 1 };
    };
    await f.runtime.connect();
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-alpha"));
    await pause();
    expect(f.runtime.getSnapshot().pendingApproval?.requestId).toBe("early-approval");
    const approval = deferred();
    const originalRequest = f.api.request;
    f.api.request = (input) =>
      input.method === "agent/approve" ? approval.promise : originalRequest(input);
    const pending = f.runtime.approve("early-approval", false, undefined, "wrong target");
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-beta"));
    await pause();
    approval.reject(new Error("expired"));
    await pending;
    expect(f.runtime.getSnapshot().remoteSessionId).toBe("session-beta");
    expect(f.runtime.getSnapshot().error).toBe("");
    expect(f.runtime.getSnapshot().pendingApproval).toBeNull();
    f.runtime.disconnect();
  });

  test("incomplete remote history blocks send until a successful authoritative reload", async () => {
    const f = setup();
    f.details.set("session-alpha", {
      transcript: [],
      liveStream: { events: [], truncated: true },
      running: false,
    });
    await selected(f);
    expect(f.runtime.getSnapshot().historyFailed).toBe(true);
    f.runtime.setDraft("preserve on history failure");
    await f.runtime.send("preserve on history failure");
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(0);
    expect(f.runtime.getSnapshot().draft).toBe("preserve on history failure");
    f.details.set("session-alpha", { transcript: [], running: false });
    await f.runtime.refresh();
    expect(f.runtime.getSnapshot().historyFailed).toBe(false);
    f.runtime.disconnect();
  });

  test("disconnect never resends an uncertain task and reconnect reconciles clientMessageId", async () => {
    const f = setup();
    await f.runtime.connect();
    const send = f.runtime.send("execute once");
    const id = f.runtime.getSnapshot().remoteSessionId!;
    const clientMessageId = String(
      f.calls.find((call) => call.method === "agent/run")!.params.clientMessageId,
    );
    const oldHandler = f.rawHandler();
    const oldConnection = f.runtime.getSnapshot().connectionId!;
    f.status("disconnected");
    f.runs[0].reject(Object.assign(new Error("ack lost"), { kind: "transport" }));
    await send;
    expect(f.runtime.getSnapshot().busy).toBe(true);
    f.rows([{ sessionId: id, running: false }]);
    f.details.set(id, {
      transcript: [
        {
          id: "user",
          type: "message",
          data: { role: "user", content: "execute once", clientMessageId },
        },
      ],
      running: false,
    });
    await f.runtime.reconnect();
    oldHandler?.({
      connectionId: oldConnection,
      bindingId: binding.id,
      environmentId: binding.environmentId,
      projectId: binding.remoteProjectId,
      method: "agent/streamEvent",
      params: { sessionId: id, event: { type: "text_delta", text: "STALE" } },
    });
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(1);
    expect(f.runtime.getSnapshot().busy).toBe(false);
    expect(f.runtime.getSnapshot().draft).toBe("");
    expect(JSON.stringify(f.runtime.getSnapshot().state)).not.toContain("STALE");
    f.runtime.disconnect();
  });

  test("certain rejection restores unsent input; uncertain absent session restores only after reconciliation", async () => {
    const f = setup();
    await f.runtime.connect();
    f.runtime.setDraft("restore me");
    const send = f.runtime.send("restore me");
    f.runs[0].reject(Object.assign(new Error("rejected"), { kind: "response" }));
    await send;
    expect(f.runtime.getSnapshot().draft).toBe("restore me");
    expect(
      f.runtime.getSnapshot().state.messages.filter((message) => message.kind === "user"),
    ).toHaveLength(0);
    const second = f.runtime.send("restore me");
    const id = f.runtime.getSnapshot().remoteSessionId!;
    f.status("disconnected");
    f.runs[1].reject(Object.assign(new Error("transport"), { kind: "transport" }));
    await second;
    expect(f.runtime.getSnapshot().draft).toBe("");
    f.details.set(
      id,
      Object.assign(new Error(`Session not found: ${id}`), { kind: "response", code: -32001 }),
    );
    await f.runtime.reconnect();
    expect(f.runtime.getSnapshot().draft).toBe("restore me");
    expect(f.runtime.getSnapshot().busy).toBe(false);
    f.runtime.disconnect();
  });

  test("rejected text and files remain recoverable beside a newer draft", async () => {
    const f = setup();
    await selected(f);
    f.runtime.setDraft("original request");
    await f.runtime.addFiles([new File(["attachment"], "original.txt", { type: "text/plain" })]);
    const originalUploads = f.runtime.getSnapshot().uploads;
    const send = f.runtime.send("original request");
    f.runtime.setDraft("new follow-up");
    f.runs[0].reject(Object.assign(new Error("rejected"), { kind: "response" }));
    await send;
    const snapshot = f.runtime.getSnapshot();
    expect(snapshot.draft).toBe("new follow-up");
    expect(snapshot.failedSubmissions).toEqual([
      { clientMessageId: expect.any(String), text: "original request", uploads: originalUploads },
    ]);
    f.runtime.restoreFailedSubmission(snapshot.failedSubmissions[0]!.clientMessageId);
    expect(f.runtime.getSnapshot().draft).toBe("original request\n\nnew follow-up");
    expect(f.runtime.getSnapshot().uploads).toEqual(originalUploads);
    expect(f.runtime.getSnapshot().failedSubmissions).toEqual([]);
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(1);
    f.runtime.disconnect();
  });

  test("restoring a rejected upload never drops files to fit the composer limit", async () => {
    const f = setup();
    await selected(f);
    let next = 0;
    f.api.upload = async (input) => ({
      id: `upload-${++next}`,
      name: input.name,
      mimeType: input.mimeType,
      size: input.bytes.length,
    });
    await f.runtime.addFiles([new File(["old"], "original.txt")]);
    const send = f.runtime.send("original request");
    f.runtime.setDraft("new draft");
    f.runs[0].reject(Object.assign(new Error("rejected"), { kind: "response" }));
    await send;
    await f.runtime.addFiles(
      Array.from({ length: 16 }, (_, i) => new File(["new"], `new-${i}.txt`)),
    );
    const id = f.runtime.getSnapshot().failedSubmissions[0]!.clientMessageId;
    f.runtime.restoreFailedSubmission(id);
    expect(f.runtime.getSnapshot().failedSubmissions).toHaveLength(1);
    expect(f.runtime.getSnapshot().uploads).toHaveLength(16);
    expect(f.runtime.getSnapshot().draft).toBe("new draft");
    f.runtime.removeUpload(f.runtime.getSnapshot().uploads[0]!.id);
    f.runtime.restoreFailedSubmission(id);
    expect(f.runtime.getSnapshot().failedSubmissions).toEqual([]);
    expect(f.runtime.getSnapshot().uploads).toHaveLength(16);
    expect(f.runtime.getSnapshot().uploads[0]?.name).toBe("original.txt");
    f.runtime.disconnect();
  });

  test("offscreen rejection restores its own Session and preserves a newer draft there", async () => {
    const f = setup();
    f.rows([
      { sessionId: "session-alpha", running: false },
      { sessionId: "session-beta", running: false },
    ]);
    await f.runtime.connect();
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-alpha"));
    await pause();
    f.runtime.setDraft("original request");
    const send = f.runtime.send("original request");
    f.runtime.setDraft("alpha follow-up");
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-beta"));
    await pause();
    f.runtime.setDraft("beta draft");
    f.runs[0].reject(Object.assign(new Error("rejected"), { kind: "response" }));
    await send;
    expect(f.runtime.getSnapshot().draft).toBe("beta draft");
    expect(f.runtime.getSnapshot().failedSubmissions).toEqual([]);
    f.runtime.selectSession(cloudSessionUiId(binding.id, "session-alpha"));
    await pause();
    expect(f.runtime.getSnapshot().draft).toBe("alpha follow-up");
    expect(f.runtime.getSnapshot().failedSubmissions[0]?.text).toBe("original request");
    f.runtime.disconnect();
  });

  test("an offscreen new Session rejected before persistence remains listed with its restored input", async () => {
    const f = setup();
    await f.runtime.connect();
    f.runtime.setDraft("new session request");
    const send = f.runtime.send("new session request");
    const originalId = f.runtime.getSnapshot().activeSessionId!;
    f.runtime.newSession();
    f.runtime.setDraft("unrelated draft");
    f.runs[0].reject(Object.assign(new Error("rejected"), { kind: "response" }));
    await send;
    await f.runtime.refresh();
    expect(f.runtime.getSnapshot().sessions.map((session) => session.id)).toContain(originalId);
    expect(f.runtime.getSnapshot().draft).toBe("unrelated draft");
    f.runtime.selectSession(originalId);
    await pause();
    expect(f.runtime.getSnapshot().draft).toBe("new session request");
    f.runtime.disconnect();
  });

  test("uncertain absent input preserves both the submitted text and a newer draft", async () => {
    const f = setup();
    await selected(f);
    const send = f.runtime.send("uncertain request");
    f.runtime.setDraft("newer draft");
    f.status("disconnected");
    f.runs[0].reject(Object.assign(new Error("transport"), { kind: "transport" }));
    await send;
    f.status("connected");
    await pause();
    expect(f.runtime.getSnapshot().draft).toBe("newer draft");
    expect(f.runtime.getSnapshot().failedSubmissions[0]?.text).toBe("uncertain request");
    f.runtime.disconnect();
  });

  test("send-completion history refresh preserves the next message's in-flight uploads", async () => {
    const f = setup();
    await selected(f);
    f.runtime.setDraft("first message");
    const sending = f.runtime.send("first message");
    const rows = deferred<unknown[]>();
    f.api.listSessions = () => rows.promise;
    f.runs[0]!.resolve({});
    await pause();
    expect(f.runtime.getSnapshot().busy).toBe(false);
    expect(f.runtime.getSnapshot().loading).toBe(false);

    const remoteUpload = deferred<any>();
    f.api.upload = () => remoteUpload.promise;
    const uploading = f.runtime.addFiles([new File(["next file"], "next.txt")]);
    await pause();
    expect(f.runtime.getSnapshot().uploading).toBe(true);
    rows.resolve([{ sessionId: "session-alpha", running: false }]);
    await sending;
    expect(f.runtime.getSnapshot().loading).toBe(false);
    expect(f.runtime.getSnapshot().uploading).toBe(true);
    const uploaded = { id: "next-file", name: "next.txt", mimeType: "text/plain", size: 9 };
    remoteUpload.resolve(uploaded);
    await uploading;
    expect(f.runtime.getSnapshot().uploading).toBe(false);
    expect(f.runtime.getSnapshot().uploads).toEqual([uploaded]);

    const next = f.runtime.send("next message");
    expect(f.calls.filter((call) => call.method === "agent/run")[1]?.params.uploadIds).toEqual([
      "next-file",
    ]);
    f.runs[1]!.resolve({});
    await next;
    f.runtime.disconnect();
  });

  test("a newer history refresh retires an older load without changing the selected Session", async () => {
    const f = setup();
    await selected(f);
    const earlier = deferred<any>();
    f.details.set("session-alpha", earlier.promise);
    const oldRefresh = f.runtime.refresh();
    await pause();
    f.details.set("session-alpha", {
      transcript: [{ type: "message", data: { role: "assistant", content: "Newest history" } }],
      running: false,
    });
    await f.runtime.refresh();
    earlier.resolve({
      data: {
        transcript: [{ type: "message", data: { role: "assistant", content: "Old history" } }],
        running: false,
      },
    });
    await oldRefresh;
    expect(JSON.stringify(f.runtime.getSnapshot().state)).toContain("Newest history");
    expect(JSON.stringify(f.runtime.getSnapshot().state)).not.toContain("Old history");
    expect(f.runtime.getSnapshot().loading).toBe(false);
    f.runtime.disconnect();
  });

  test("automatic reconnect retires an interrupted upload and ignores its late completion", async () => {
    const f = setup();
    await selected(f);
    const first = deferred<any>();
    const second = deferred<any>();
    let uploads = 0;
    f.api.upload = () => (++uploads === 1 ? first.promise : second.promise);
    const oldUpload = f.runtime.addFiles([new File(["old"], "old.txt")]);
    await pause();
    expect(f.runtime.getSnapshot().uploading).toBe(true);
    f.status("disconnected");
    expect(f.runtime.getSnapshot().uploading).toBe(false);
    f.status("connected");
    await pause();
    const freshUpload = f.runtime.addFiles([new File(["new"], "new.txt")]);
    await pause();
    first.resolve({ id: "old", name: "old.txt", mimeType: "text/plain", size: 3 });
    await oldUpload;
    expect(f.runtime.getSnapshot().uploading).toBe(true);
    expect(f.runtime.getSnapshot().uploads).toEqual([]);
    second.resolve({ id: "new", name: "new.txt", mimeType: "text/plain", size: 3 });
    await freshUpload;
    expect(f.runtime.getSnapshot().uploading).toBe(false);
    expect(f.runtime.getSnapshot().uploads.map((upload) => upload.id)).toEqual(["new"]);
    f.runtime.disconnect();
  });

  test("stop waits for remote authority instead of claiming local cancellation", async () => {
    const f = setup();
    await f.runtime.connect();
    const send = f.runtime.send("running");
    const id = f.runtime.getSnapshot().remoteSessionId!;
    f.details.set(id, { transcript: [], running: true });
    await f.runtime.stop();
    expect(f.calls.find((call) => call.method === "agent/cancel")?.params).toEqual({
      sessionId: id,
    });
    expect(f.runtime.getSnapshot().busy).toBe(true);
    f.runs[0].resolve({});
    await send;
    f.runtime.disconnect();
  });

  test("switching away preserves draft/upload identity and uploads explicit bytes only", async () => {
    const f = setup();
    await f.runtime.connect();
    f.runtime.setDraft("unsent");
    await f.runtime.addFiles([new File(["remote bytes"], "note.txt", { type: "text/plain" })]);
    const id = f.runtime.getSnapshot().remoteSessionId;
    expect(f.runtime.getSnapshot().uploads[0]).toEqual({
      id: "upload-0001",
      name: "note.txt",
      mimeType: expect.stringContaining("text/plain"),
      size: 12,
    });
    f.runtime.disconnect();
    await f.runtime.connect();
    expect(f.runtime.getSnapshot().remoteSessionId).toBe(id);
    expect(f.runtime.getSnapshot().draft).toBe("unsent");
    expect(f.runtime.getSnapshot().uploads).toHaveLength(1);
    f.runtime.disconnect();
  });
});

describe("native cloud history completeness", () => {
  test("replays a real multi-page durable journal into native user/tool/assistant cards", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-cloud-history-"));
    temporaryDirectories.push(root);
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "remote-history");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "remote-history", "run", "legacy-meta");
    writer.append({
      type: "session_user_message",
      text: "durable question",
      clientMessageId: "durable-input",
    });
    writer.append({ type: "stream_request_start", turnNumber: 1 });
    writer.append({ type: "text_delta", text: "durable answer" });
    writer.append({
      type: "tool_use_start",
      toolCall: { id: "durable-tool", toolName: "Bash", args: { command: "pwd" } },
    });
    writer.append({
      type: "tool_result",
      result: { id: "durable-tool", result: "/remote", isError: false },
    });
    writer.append({ type: "turn_complete", reason: "completed" } as any);
    const first = readOutputJournal(root, "remote-history", { maxFrames: 2 });
    const proof = {
      unpaired: false,
      inputIds: ["durable-input"],
      incarnation: first.coverageIdentity,
      journalIdentity: writer.identityPin,
      outputCursor: first.through,
    };
    const restored = await hydrateCloudHistory({
      detail: {
        transcript: [
          { id: "legacy-meta", type: "session_meta", data: { sessionId: "remote-history" } },
        ],
        outputJournal: first,
        outputCoverage: proof,
        running: false,
      },
      buffered: [],
      read: async (options) =>
        readOutputJournal(root, "remote-history", { ...options, maxFrames: 2 }),
      coverage: async () => proof,
      canContinue: () => true,
    });
    expect(restored.state.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "user",
          text: "durable question",
          clientMessageId: "durable-input",
        }),
        expect.objectContaining({ kind: "assistant", text: "durable answer", done: true }),
        expect.objectContaining({
          kind: "tool",
          id: "durable-tool",
          result: "/remote",
          status: "succeeded",
        }),
      ]),
    );
    expect(restored.state.outputCursor).toBe(first.through);
  });

  test("shared transcript projection folds native tools and assistant messages", () => {
    const state = replayCloudTranscript([
      {
        type: "tool_use",
        data: { toolCallId: "tool", toolName: "Bash", args: { command: "pwd" } },
      },
      { type: "tool_result", data: { toolCallId: "tool", result: "remote" } },
    ]);
    expect(state.messages).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolName: "Bash",
        result: "remote",
        status: "succeeded",
      }),
    );
  });
  test("buffered live deltas join the journal once: committed runs come from the fold", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-cloud-live-"));
    temporaryDirectories.push(root);
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "remote-live");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "remote-live", "run", "legacy-meta");
    writer.append({ type: "session_user_message", text: "question", clientMessageId: "input" });
    writer.append({ type: "stream_request_start", turnNumber: 1 });
    const committed = writer.append({ type: "text_delta", text: "Hello there" });
    const page = readOutputJournal(root, "remote-live");
    const proof = {
      unpaired: false,
      inputIds: ["input"],
      incarnation: page.coverageIdentity,
      journalIdentity: writer.identityPin,
      outputCursor: committed,
    };
    const live = (event: Record<string, unknown>) => ({ sessionId: "remote-live", event }) as any;
    const restored = await hydrateCloudHistory({
      detail: {
        transcript: [
          { id: "legacy-meta", type: "session_meta", data: { sessionId: "remote-live" } },
        ],
        outputJournal: page,
        outputCoverage: proof,
        running: true,
      },
      buffered: [
        live({ type: "text_delta", text: "Hello " }),
        live({ type: "text_delta", text: "there" }),
        live({ type: "output_checkpoint", outputCursor: committed }),
        live({ type: "text_delta", text: ", more" }),
      ],
      read: async (options) => readOutputJournal(root, "remote-live", options),
      coverage: async () => proof,
      canContinue: () => true,
    });
    const replies = restored.state.messages.filter((message) => message.kind === "assistant");
    expect(replies.map((message) => (message as { text: string }).text)).toEqual([
      "Hello there, more",
    ]);
  });
  test("fails closed for truncated snapshots without a durable journal", async () => {
    await expect(
      hydrateCloudHistory({
        detail: { transcript: [], liveStream: { events: [], truncated: true } },
        buffered: [],
        read: async () => ({ status: "unavailable" }) as any,
        coverage: async () => ({ unpaired: false, inputIds: [] }),
        canContinue: () => true,
      }),
    ).rejects.toThrow("incomplete");
  });
  test("fails closed when durable output is missing its exact legacy prefix", async () => {
    await expect(
      hydrateCloudHistory({
        detail: {
          transcript: [],
          outputJournal: { status: "ok", legacyBaseThroughEventId: "missing" } as any,
        },
        buffered: [],
        read: async () => ({ status: "unavailable" }) as any,
        coverage: async () => ({ unpaired: false, inputIds: [] }),
        canContinue: () => true,
      }),
    ).rejects.toThrow("exact legacy base");
  });

  test("a cloud model question carries its deadline, keeps waiting remotely and records a skip", async () => {
    const f = setup();
    await selected(f);
    const expiresAt = Date.now() + 90_000;
    f.event("agent/approvalRequest", {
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
    expect(f.runtime.getSnapshot().state.messages).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        requestId: "q",
        expiresAt,
        keepWaitable: true,
        skippable: true,
        options: [{ label: "Review", description: "page", recommended: true }],
      }),
    );
    await f.runtime.keepWaiting("q");
    expect(f.calls.find((call) => call.method === "agent/approvalKeepWaiting")?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "q",
    });
    // The host republishes the same request without a deadline.
    f.event("agent/approvalRequest", {
      sessionId: "session-alpha",
      requestId: "q",
      request: { toolName: "__ask_user__", args: { question: "Which page?", skippable: true } },
    });
    expect(f.runtime.getSnapshot().state.messages).toContainEqual(
      expect.objectContaining({ requestId: "q", expiresAt: undefined, keepWaitable: false }),
    );
    await f.runtime.approve("q", false, undefined, undefined, "已跳过");
    expect(f.calls.filter((call) => call.method === "agent/approve").at(-1)?.params).toEqual({
      sessionId: "session-alpha",
      requestId: "q",
      decision: { approved: false },
    });
    expect(f.runtime.getSnapshot().state.messages).toContainEqual(
      expect.objectContaining({ requestId: "q", answer: "已跳过" }),
    );
    f.runtime.disconnect();
  });
});

describe("running Session answered with a durable prefix only", () => {
  const saved = [
    {
      id: "u1",
      type: "message",
      data: { role: "user", content: "question", clientMessageId: "c1" },
    },
    { id: "a1", type: "message", data: { role: "assistant", content: "saved step" } },
  ];
  const partial = {
    transcript: saved,
    running: true,
    streamCursor: { epoch: "hub", sequence: 4 },
    liveStream: { events: [], truncated: true },
    outputCoverage: { unpaired: false, inputIds: [] },
    liveTailPending: true,
  };
  const finished = {
    transcript: [
      ...saved,
      { id: "a2", type: "message", data: { role: "assistant", content: "final answer" } },
    ],
    running: false,
  };
  const texts = (f: ReturnType<typeof setup>) =>
    f.runtime
      .getSnapshot()
      .state.messages.map((message) => ("text" in message ? message.text : message.kind));
  const detailCalls = (f: ReturnType<typeof setup>) =>
    f.calls.filter((call) => call.params.type === "session_detail").length;

  test("a spectator sees saved content, cannot send, and reloads authority when the run ends", async () => {
    const f = setup();
    f.details.set("session-alpha", partial);
    await selected(f);
    let snapshot = f.runtime.getSnapshot();
    expect(snapshot.historyFailed).toBe(false);
    expect(snapshot.historyPartial).toBe(true);
    expect(snapshot.error).toBe("");
    expect(texts(f)).toEqual(["question", "saved step"]);
    // Live tail after the snapshot is not joined to a partial view.
    f.event("agent/streamEvent", {
      sessionId: "session-alpha",
      hubEpoch: "hub",
      hubSequence: 5,
      event: { type: "text_delta", text: "fragment" },
    });
    expect(texts(f).join()).not.toContain("fragment");
    f.runtime.setDraft("not yet");
    await f.runtime.send("not yet");
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(0);
    expect(f.runtime.getSnapshot().draft).toBe("not yet");
    // No local submission: the end of the run alone triggers one authoritative reload.
    f.details.set("session-alpha", finished);
    const before = detailCalls(f);
    f.event("serve/sessionStatus", { sessionId: "session-alpha", running: false });
    await pause();
    await pause();
    expect(detailCalls(f)).toBe(before + 1);
    snapshot = f.runtime.getSnapshot();
    expect(snapshot.historyPartial).toBe(false);
    expect(snapshot.historyFailed).toBe(false);
    expect(texts(f)).toEqual(["question", "saved step", "final answer"]);
    expect(snapshot.draft).toBe("not yet");
    void f.runtime.send("now");
    await pause();
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(1);
    f.runs[0]!.resolve({});
    await pause();
    f.runtime.disconnect();
  });

  test("an unproven truncated running Session stays restricted, then recovers after the run", async () => {
    const f = setup();
    f.details.set("session-alpha", { ...partial, liveTailPending: undefined });
    await selected(f);
    expect(f.runtime.getSnapshot().historyFailed).toBe(true);
    expect(f.runtime.getSnapshot().historyPartial).toBe(false);
    f.details.set("session-alpha", finished);
    f.event("serve/sessionStatus", { sessionId: "session-alpha", running: false });
    await pause();
    await pause();
    expect(f.runtime.getSnapshot().historyFailed).toBe(false);
    expect(texts(f)).toEqual(["question", "saved step", "final answer"]);
    f.runtime.disconnect();
  });

  test("a run that ends while the snapshot is in flight is reloaded exactly once", async () => {
    const f = setup();
    const answer = deferred();
    f.details.set("session-alpha", answer.promise);
    await selected(f);
    expect(f.runtime.getSnapshot().loading).toBe(true);
    f.event("serve/sessionStatus", { sessionId: "session-alpha", running: false });
    f.details.set("session-alpha", finished);
    answer.resolve({ data: partial });
    for (let i = 0; i < 4; i++) await pause();
    expect(detailCalls(f)).toBe(2);
    expect(f.runtime.getSnapshot().historyPartial).toBe(false);
    expect(texts(f)).toEqual(["question", "saved step", "final answer"]);
    // A duplicate late status for the finished run does not start a reload loop.
    f.event("serve/sessionStatus", { sessionId: "session-alpha", running: false });
    for (let i = 0; i < 4; i++) await pause();
    expect(detailCalls(f)).toBe(2);
    f.runtime.disconnect();
  });

  test("a still-running answer to the follow-up reload keeps the partial view without looping", async () => {
    const f = setup();
    f.details.set("session-alpha", partial);
    await selected(f);
    f.event("serve/sessionStatus", { sessionId: "session-alpha", running: false });
    for (let i = 0; i < 4; i++) await pause();
    expect(detailCalls(f)).toBe(2);
    expect(f.runtime.getSnapshot().historyPartial).toBe(true);
    for (let i = 0; i < 4; i++) await pause();
    expect(detailCalls(f)).toBe(2);
    f.runtime.disconnect();
  });

  test("the end of another Session's run neither reloads nor touches the selected one", async () => {
    const f = setup();
    f.details.set("session-alpha", partial);
    await selected(f);
    const before = detailCalls(f);
    f.event("serve/sessionStatus", { sessionId: "session-beta", running: false });
    await pause();
    expect(detailCalls(f)).toBe(before);
    expect(f.runtime.getSnapshot().historyPartial).toBe(true);
    expect(texts(f)).toEqual(["question", "saved step"]);
    f.runtime.disconnect();
  });

  test("buffer overflow during hydration fails closed even with the hint", async () => {
    const f = setup();
    const answer = deferred();
    f.details.set("session-alpha", answer.promise);
    await selected(f);
    for (let i = 0; i < 2050; i++)
      f.event("agent/streamEvent", {
        sessionId: "session-alpha",
        hubEpoch: "hub",
        hubSequence: 10 + i,
        event: { type: "text_delta", text: "x" },
      });
    answer.resolve({ data: partial });
    for (let i = 0; i < 4; i++) await pause();
    expect(f.runtime.getSnapshot().historyFailed).toBe(true);
    expect(f.runtime.getSnapshot().historyPartial).toBe(false);
    f.runtime.disconnect();
  });
});

describe("Sessions owned by the Hub Session input protocol", () => {
  const webRow = (id: string, inputProtocol?: string) => ({
    sessionId: id,
    title: "Web conversation",
    startedAt: 1,
    lastActiveAt: 2,
    running: false,
    ...(inputProtocol ? { inputProtocol } : {}),
  });

  test("a Web-owned Session is read-only on selection and never takes the draft", async () => {
    const f = setup();
    f.rows([webRow("web-chat", "session-v2"), webRow("desktop-chat")]);
    f.details.set("web-chat", { transcript: [], running: false, inputProtocol: "session-v2" });
    await f.runtime.connect();
    f.runtime.selectSession(cloudSessionUiId(binding.id, "web-chat"));
    await pause();
    expect(f.runtime.getSnapshot().webOnly).toBe(true);
    f.runtime.setDraft("continue from desktop");
    await f.runtime.send("continue from desktop");
    await f.runtime.addFiles([new File(["x"], "later.txt", { type: "text/plain" })]);
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(0);
    expect(f.runtime.getSnapshot().draft).toBe("continue from desktop");
    expect(f.runtime.getSnapshot().uploads).toEqual([]);
    // Switching to a Session this client created keeps the ordinary flow.
    f.runtime.selectSession(cloudSessionUiId(binding.id, "desktop-chat"));
    await pause();
    expect(f.runtime.getSnapshot().webOnly).toBe(false);
    f.runtime.setDraft("desktop follow-up");
    const sent = f.runtime.send("desktop follow-up");
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(1);
    f.runs[0].resolve({});
    await sent;
    // Returning restores the Web Session's own draft and read-only marker.
    f.runtime.selectSession(cloudSessionUiId(binding.id, "web-chat"));
    await pause();
    expect(f.runtime.getSnapshot()).toMatchObject({ webOnly: true, draft: "continue from desktop" });
    f.runtime.disconnect();
  });

  test("the detail answer marks a Session the list has not caught up with", async () => {
    const f = setup();
    f.details.set("session-alpha", { transcript: [], running: false, inputProtocol: "session-v2" });
    await selected(f);
    expect(f.runtime.getSnapshot().webOnly).toBe(true);
    f.runtime.disconnect();
  });

  test("a Session claimed by Web after selection keeps the refused input and turns read-only", async () => {
    const f = setup();
    await selected(f);
    expect(f.runtime.getSnapshot().webOnly).toBe(false);
    f.runtime.setDraft("raced with web");
    const send = f.runtime.send("raced with web");
    f.runs[0].reject(
      Object.assign(new Error("Use the session input protocol"), { kind: "response", code: -32601 }),
    );
    await send;
    const snapshot = f.runtime.getSnapshot();
    expect(snapshot.webOnly).toBe(true);
    expect(snapshot.draft).toBe("raced with web");
    expect(f.calls.filter((call) => call.method === "agent/run")).toHaveLength(1);
    f.runtime.disconnect();
  });
});
