import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  encodeSessionInputIntent,
  mobileInputAttachmentBatch,
  mobileUploadNoSpace,
  type SessionInput,
  type SessionInputReceipt,
} from "@cjhyy/code-shell-core/session-v2";
import {
  MOBILE_UPLOAD_TTL_MS,
  materializeMobileAttachments,
  MobileUploadService,
} from "@cjhyy/code-shell-server/mobile-remote";
import { SessionFolderMissingError } from "./output-recovery-authority.js";
import {
  phoneSessionQueue,
  preparePhoneInputAttachments,
  submitPhoneSessionInput,
} from "./session-v2-input.js";

const key = {
  hostId: "host",
  projectId: "project",
  sessionId: "session",
  inputId: "input",
  operationId: "operation",
};
const intent: SessionInput = { ...key, channel: "mobile", input: { text: "original" } };
const viewer = { viewerId: "bound-tab", deviceId: "paired-device" };
const signal = new AbortController().signal;

function fixture(prior: SessionInputReceipt = { ...key, status: "missing" }, expected = intent) {
  const calls: string[] = [];
  const accepted = { ...key, status: "accepted" as const, turnId: "first-turn" };
  let next = prior;
  const authority = {
    cwd: "/fixture",
    projectId: key.projectId,
    assertCurrent() {},
    release: () => calls.push("release"),
  };
  const deps: Parameters<typeof submitPhoneSessionInput>[0] = {
    async lookup(device, params, lifetime) {
      expect(device).toBe(viewer.deviceId);
      expect(lifetime).toBe(signal);
      expect(params).toEqual({
        ...key,
        inputDigest: createHash("sha256").update(encodeSessionInputIntent(expected)).digest("hex"),
      });
      calls.push("lookup");
      return { result: next };
    },
    async capture(tab, device, scope, lifetime) {
      expect([tab, device, scope, lifetime]).toEqual([
        viewer.viewerId,
        viewer.deviceId,
        key,
        signal,
      ]);
      calls.push("capture");
      return authority;
    },
    async reserve(device, submitted, lifetime) {
      expect([device, submitted, lifetime]).toEqual([viewer.deviceId, expected, signal]);
      calls.push("reserve");
      next = { ...key, status: "unknown" };
      return { token: "durable-reservation" };
    },
    async dispatch(command, token, captured) {
      expect(command).toMatchObject({ ...viewer, key, input: expected.input });
      expect("type" in command || "type" in command.input).toBe(false);
      expect([token, captured]).toEqual(["durable-reservation", authority]);
      calls.push("dispatch");
      next = accepted;
      return {
        status: "accepted",
        cwd: authority.cwd,
        clientMessageId: key.inputId,
        attachments: [],
      };
    },
    async reject(scope, token, message, lifetime) {
      expect([scope, token, lifetime]).toEqual([key, "durable-reservation", signal]);
      calls.push("reject");
      next = { ...key, status: "rejected", message };
    },
  };
  return {
    accepted,
    calls,
    deps,
    submit: (params: unknown = expected) =>
      submitPhoneSessionInput(deps, { ...viewer, params }, signal),
  };
}

test("only a first scoped write captures a selection, reserves and dispatches; recovery just reads", async () => {
  const h = fixture();
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(h.calls).toEqual([
    "lookup",
    "capture",
    "reserve",
    "dispatch",
    "lookup",
    "release",
    "lookup",
  ]);
  const otherDevice = fixture();
  otherDevice.deps.capture = async () => {
    otherDevice.calls.push("capture");
    throw Error("Unselected");
  };
  expect(await otherDevice.submit()).toMatchObject({ error: { code: -32010 } });
  expect(otherDevice.calls).toEqual(["lookup", "capture"]);
});

test("a Session the Host refuses stays refused even when its folder is missing", async () => {
  const h = fixture();
  h.deps.capture = async () => {
    throw new SessionFolderMissingError();
  };
  expect(await h.submit()).toMatchObject({
    error: { code: -32603, data: { delivery: "not_sent" } },
  });
  h.deps.lookup = async () => ({ error: { code: -32010, message: "Refused" } });
  expect(await h.submit()).toEqual({ error: { code: -32010, message: "Refused" } });
});

test("a raced reservation returns the original result with no dispatch", async () => {
  const h = fixture();
  h.deps.reserve = async () => {
    h.calls.push("lost race");
    return { result: { receipt: h.accepted } };
  };
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(h.calls).toEqual(["lookup", "capture", "lost race", "release"]);
});

test("only a dispatch rejection reaches Host rejection; ambiguous handoff stays unknown", async () => {
  const refused = fixture();
  refused.deps.dispatch = async () => ({ status: "rejected", message: "Stopped before handoff" });
  expect(await refused.submit()).toEqual({
    result: { receipt: { ...key, status: "rejected", message: "Stopped before handoff" } },
  });
  // The record is read first: a written input outranks a reported rejection.
  expect(refused.calls).toEqual([
    "lookup",
    "capture",
    "reserve",
    "lookup",
    "reject",
    "lookup",
    "release",
  ]);
  const lost = fixture();
  lost.deps.dispatch = async () => {
    throw Error("Transport response lost");
  };
  expect(await lost.submit()).toEqual({ result: { receipt: { ...key, status: "unknown" } } });
  expect(await lost.submit()).toEqual({ result: { receipt: { ...key, status: "unknown" } } });
  expect(lost.calls).toEqual(["lookup", "capture", "reserve", "lookup", "release", "lookup"]);
});

test("a phone that disconnects during the handoff still finds the definite refusal", async () => {
  const connection = new AbortController();
  let next: SessionInputReceipt = { ...key, status: "missing" };
  const alive = (lifetime: AbortSignal) => {
    if (lifetime.aborted) throw Error("Connection closed");
  };
  const deps: Parameters<typeof submitPhoneSessionInput>[0] = {
    async lookup(_device, _params, lifetime) {
      alive(lifetime);
      return { result: next };
    },
    capture: async () => ({
      cwd: "/fixture",
      projectId: key.projectId,
      assertCurrent() {},
      release() {},
    }),
    async reserve() {
      next = { ...key, status: "unknown" };
      return { token: "durable-reservation" };
    },
    async dispatch() {
      connection.abort();
      return { status: "rejected", message: "Not sent" };
    },
    async reject(_key, _token, message, lifetime) {
      alive(lifetime);
      next = { ...key, status: "rejected", message };
    },
  };
  await submitPhoneSessionInput(deps, { ...viewer, params: intent }, connection.signal);
  expect(next).toEqual({ ...key, status: "rejected", message: "Not sent" });
  // The reconnected phone asks by the original key and nothing runs again.
  deps.dispatch = async () => {
    throw Error("Sent twice");
  };
  expect(
    await submitPhoneSessionInput(deps, { ...viewer, params: intent }, signal),
  ).toEqual({ result: { receipt: next } });
});

test.each([
  { queue: true },
  { deviceId: "forged" },
  { model: "forged" },
  { configuredModel: {} },
  { text: undefined },
  { text: " \n" },
  { text: "x".repeat(512 * 1024 + 1) },
  { attachments: [{ transport: "upload", name: "bad" }] },
  { modelKey: "unsupported/x" },
  { modelKey: "codex/x", nativeConnectionId: "native" },
  { permissionMode: "admin" },
  { nativeConnectionId: "bad\n" },
  { modelTraceSource: "unscoped" },
])("invalid work-input values reach neither reservation nor dispatch", async (invalid) => {
  const h = fixture();
  expect(await h.submit({ ...intent, input: { ...intent.input, ...invalid } })).toMatchObject({
    error: { code: -32602 },
  });
  expect(h.calls).toEqual([]);
});

test("work preparation issues no tickets for an invalid model or retired authority", async () => {
  const uploads = [
    { clientId: "png", name: "sample.png", mime: "image/png", size: 310_000 },
    { clientId: "pdf", name: "sample.pdf", mime: "application/pdf", size: 410 },
  ];
  const params = { ...key, uploads };
  let granted = true;
  let selected = true;
  let mints = 0;
  let released = 0;
  let full = false;
  const root = mkdtempSync(join(tmpdir(), "phone-uploads-full-"));
  const fullDisk = new MobileUploadService({ rootDir: root, freeBytes: () => 0 });
  const resumed: unknown[] = [];
  const deps: Parameters<typeof preparePhoneInputAttachments>[0] = {
    async capture() {
      if (!selected) throw Error("Viewer lost");
      return {
        cwd: "/fixture",
        projectId: key.projectId,
        assertCurrent() {
          if (!granted) throw Error("Revoked");
        },
        release() {
          released++;
        },
      };
    },
    async lookup() {
      return { result: { ...key, status: "missing" } };
    },
    uploads: {
      beginForInput(device, owner, batch, resumable) {
        if (full) return fullDisk.beginForInput(device, owner, batch, resumable);
        resumed.push(resumable);
        expect([device, owner, batch]).toEqual([
          viewer.deviceId,
          { ...key, viewerId: viewer.viewerId },
          uploads,
        ]);
        mints++;
        return batch.map(({ clientId }, index) => {
          const uploadId = String(index).repeat(32);
          return { clientId, uploadId, putUrl: "/api/mobile/uploads/" + uploadId, expiresAt: 100 };
        });
      },
      async retireRejectedInput() {
        throw Error("Unexpected retirement");
      },
    },
  };
  const prepare = (value: unknown = params) =>
    preparePhoneInputAttachments(deps, { ...viewer, params: value }, signal);
  for (const model of [{ modelKey: "gpt-6" }, { modelKey: "codex/gpt-6", nativeConnectionId: "n" }])
    expect(await prepare({ ...params, ...model })).toMatchObject({ error: { code: -32602 } });
  expect(await prepare({ ...params, viewerId: "spoofed" })).toMatchObject({
    error: { code: -32602 },
  });
  expect(await prepare({ ...params, uploads: [...uploads, ...uploads, ...uploads] })).toMatchObject(
    { error: { code: -32602 } },
  );
  expect(mints).toBe(0);
  selected = false;
  expect(await prepare()).toMatchObject({ error: { code: -32010 } });
  selected = true;
  granted = false;
  expect(await prepare()).toMatchObject({ error: { code: -32010 } });
  expect(mints).toBe(0);
  granted = true;
  // An external model takes any file, like a native one.
  const accepted = await prepare({ ...params, modelKey: "codex/gpt-6" });
  expect(
    "result" in accepted && mobileInputAttachmentBatch.result.parse(accepted.result),
  ).toHaveLength(2);
  expect([mints, released]).toEqual([1, 4]);
  await prepare({ ...params, resumable: true });
  expect(resumed).toEqual([undefined, true]);
  full = true;
  expect(await prepare({ ...params, resumable: true })).toMatchObject({
    error: { code: mobileUploadNoSpace },
  });
  await fullDisk.dispose();
  rmSync(root, { recursive: true, force: true });
});

test("only the winning reservation with current authority and a durable rejection settles uploads", async () => {
  const attachments = [
    {
      clientId: "upload",
      mime: "application/pdf",
      transport: "upload",
      name: "sample.pdf",
      uploadId: "ticket",
      size: 5,
    },
  ];
  const request = { ...intent, input: { ...intent.input, attachments } };
  for (const scenario of [
    "rejected",
    "unknown",
    "revoked",
    "saved-unknown",
    "storage-failure",
  ] as const) {
    const h = fixture(undefined, request);
    const retired: unknown[] = [];
    h.deps.uploads = {
      async retireRejectedInput(...args) {
        retired.push(args);
      },
    };
    let physicallyDispatched = false;
    h.deps.dispatch = async () => {
      h.calls.push("physical");
      physicallyDispatched = true;
      return scenario === "unknown"
        ? { status: "unknown", message: "Unconfirmed", clientMessageId: key.inputId }
        : { status: "rejected", message: "Unsupported" };
    };
    if (scenario === "revoked") {
      const capture = h.deps.capture;
      h.deps.capture = async (...args) => ({
        ...(await capture(...args)),
        assertCurrent() {
          if (physicallyDispatched) throw Error("Selection revoked");
        },
      });
    }
    if (scenario === "saved-unknown") h.deps.reject = async () => {};
    if (scenario === "storage-failure")
      h.deps.reject = async () => {
        throw Error("Storage lost");
      };
    if (scenario === "storage-failure") await expect(h.submit()).rejects.toThrow("Storage lost");
    else {
      expect(await h.submit()).toMatchObject({
        result: {
          receipt: {
            status: ["unknown", "saved-unknown"].includes(scenario) ? "unknown" : "rejected",
          },
        },
      });
      // A same-ID retry only reads. It cannot settle a later upload.
      await h.submit();
    }
    expect(h.calls.filter((call) => call === "physical")).toHaveLength(1);
    expect(retired).toEqual(
      scenario === "rejected"
        ? [[viewer.deviceId, { ...key, viewerId: viewer.viewerId }, attachments]]
        : [],
    );
  }
});

test("a registered reservation clears a stale creation hint before dispatch", async () => {
  const h = fixture();
  const { capture, reserve } = h.deps;
  h.deps.capture = async (...args) => ({
    ...(await capture(...args)),
    draft: { rootId: "root", identity: "mount" },
  });
  h.deps.reserve = async (...args) => ({ ...(await reserve(...args)), registered: true as const });
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(h.calls).toContain("dispatch");
});

test("a fresh input waits for transcript evidence by reading its original receipt only", async () => {
  const h = fixture();
  let lookups = 0;
  const draft = { rootId: "root", identity: "mount" };
  const capture = h.deps.capture;
  h.deps.capture = async (...args) => ({ ...(await capture(...args)), draft });
  h.deps.lookup = async () => {
    h.calls.push("lookup");
    lookups++;
    if (lookups === 1) return { error: { code: -32010, message: "Not registered yet" } };
    if (lookups === 2) return { result: { ...key, status: "unknown" } };
    return { result: h.accepted };
  };
  h.deps.reserve = async (_device, _input, _signal, proof) => {
    expect(proof).toEqual(draft);
    h.calls.push("reserve");
    return { token: "durable-reservation" };
  };
  h.deps.dispatch = async () => {
    h.calls.push("dispatch");
    return {
      status: "accepted", cwd: "/fixture", clientMessageId: key.inputId, attachments: [],
    };
  };
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(h.calls).toEqual(["lookup", "capture", "reserve", "dispatch", "lookup", "lookup", "release"]);
});

test("a selected command is part of the reserved intent and its replay only reads the receipt", async () => {
  const command = { name: "/check", revision: "a".repeat(64) };
  const input = { text: "/check now", command };
  const h = fixture(undefined, { ...intent, input });

  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(h.calls.filter((c) => c === "dispatch")).toHaveLength(1);
  for (const invalid of [
    { text: "/checkmate" },
    { command: { ...command, revision: "bad" } },
    { text: "/check x\0" },
    { modelKey: "codex/model" },
  ])
    expect(await h.submit({ ...intent, input: { ...input, ...invalid } })).toMatchObject({
      error: { code: -32602 },
    });
});

test("turn effort participates in the V2 reservation, with no mixed selectors or unscoped override", async () => {
  const turnModel = { id: "text", effort: "high", revision: "a".repeat(64) };
  const input = { text: "task", turnModel };
  const h = fixture(undefined, { ...intent, input });
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(await h.submit()).toEqual({ result: { receipt: h.accepted } });
  expect(h.calls.filter((c) => c === "dispatch")).toHaveLength(1);
  expect(encodeSessionInputIntent({ ...intent, input })).not.toEqual(
    encodeSessionInputIntent({
      ...intent,
      input: { ...input, turnModel: { ...turnModel, effort: "low" } },
    }),
  );
  for (const invalid of [
    { nativeConnectionId: "text" },
    { modelKey: "codex/gpt" },
    { effort: "low" },
    ...[
      { revision: "" },
      { effort: "turbo" },
      { effort: 123 },
      { persist: true },
      { id: " " },
      { id: "a\nb" },
    ].map((p) => ({ turnModel: { ...turnModel, ...p } })),
  ])
    expect(await h.submit({ ...intent, input: { ...input, ...invalid } })).toMatchObject({
      error: { code: -32602 },
    });
});

/** A phone's messages with one real upload each, and what the Host's queue lists of them. */
async function queueWithFiles() {
  const root = mkdtempSync(join(tmpdir(), "cs-phone-queue-"));
  let now = Date.now();
  const open = () =>
    new MobileUploadService({ rootDir: join(root, "up"), now: () => now, cleanupIntervalMs: 0 });
  let uploads = open();
  await uploads.ready();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  type Item = Record<string, unknown> & { id: string; mine: boolean; status: string };
  let items: Item[] = [];
  const owner = (inputId: string, viewerId: string) => ({
    ...key,
    inputId,
    operationId: inputId,
    viewerId,
  });
  const run = (action: Record<string, unknown>, change?: () => void, lost = false) =>
    phoneSessionQueue(
      uploads,
      viewer.deviceId,
      { hostId: key.hostId, sessionId: key.sessionId, action } as never,
      async () => {
        change?.();
        if (lost) throw Error("connection lost");
        return { result: { items } };
      },
    );
  return {
    get uploads() {
      return uploads;
    },
    async restart() {
      await uploads.dispose();
      uploads = open();
      await uploads.ready();
    },
    wait: (ms: number) => void (now += ms),
    read: () => run({ kind: "read" }),
    async upload(inputId: string, viewerId = viewer.viewerId) {
      const file = { clientId: "a", name: "a.png", mime: "image/png" as const, size: png.length };
      const [ticket] = uploads.beginForInput(viewer.deviceId, owner(inputId, viewerId), [file]);
      const request = new PassThrough() as unknown as IncomingMessage & PassThrough;
      request.method = "PUT";
      request.headers = { "content-type": file.mime };
      const status: number[] = [];
      const done = uploads.acceptPut(ticket!.uploadId, request, {
        writeHead: (code: number) => status.push(code),
        end() {},
      } as unknown as ServerResponse);
      request.end(png);
      await done;
      expect(status).toEqual([201]);
      return { ...file, transport: "upload" as const, uploadId: ticket!.uploadId };
    },
    enqueue(id: string, file: object, lost = false) {
      const item = { id, inputId: id, text: id, payload: { text: id, attachments: [file] } };
      return run(
        { kind: "enqueue", generation: "g", item },
        () => (items = [...items, { ...item, mine: true, status: "queued" }]),
        lost,
      );
    },
    remove: (id: string) => (items = items.filter((item) => item.id !== id)),
    /** What dispatching the queued message does with its files. */
    deliver: (id: string, file: object, viewerId: string) =>
      materializeMobileAttachments({
        deviceId: viewer.deviceId,
        cwd: root,
        sessionId: key.sessionId,
        attachments: [file as never],
        uploadOwner: owner(id, viewerId),
        uploads,
      }),
    spool: (file: { uploadId: string }) =>
      readdirSync(join(root, "up"), { recursive: true }).some((path) =>
        path.endsWith(file.uploadId + ".upload"),
      ),
    async close() {
      await uploads.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a queued message keeps its files behind a long turn and across the phone's connections", async () => {
  const h = await queueWithFiles();
  try {
    const kept = await h.upload("kept");
    const lost = await h.upload("lost");
    expect(await h.enqueue("kept", kept)).toHaveProperty("result");
    // The reply never reaches the phone, which stays away longer than a ticket lives.
    await expect(h.enqueue("lost", lost, true)).rejects.toThrow("connection lost");
    // Never uploaded again while queued: the entry names this very file.
    expect(() =>
      h.uploads.beginForInput(
        viewer.deviceId,
        { ...key, inputId: "kept", operationId: "kept", viewerId: viewer.viewerId },
        [kept],
      ),
    ).toThrow("already exist");
    h.wait(MOBILE_UPLOAD_TTL_MS * 3);
    // The account grant ran out meanwhile; the same device is authorized again.
    await h.uploads.revokeDevice(viewer.deviceId, true);
    await expect(h.deliver("kept", kept, "later-tab")).rejects.toThrow("revoked");
    h.uploads.restoreDevice(viewer.deviceId);
    await h.uploads.cleanupExpired();
    await expect(h.deliver("other", kept, "later-tab")).rejects.toThrow("another work input");
    for (const [id, file] of [["kept", kept], ["lost", lost]] as const)
      expect((await h.deliver(id, file, "later-tab")).metas).toHaveLength(1);
  } finally {
    await h.close();
  }
});

test("files of a message that left the queue are not kept, and neither are a revoked phone's", async () => {
  const h = await queueWithFiles();
  try {
    const gone = await h.upload("gone");
    const waiting = await h.upload("waiting");
    await h.enqueue("gone", gone);
    await h.enqueue("waiting", waiting);
    // Another device cancelled it; this phone's next read of the queue shows that.
    h.remove("gone");
    await h.read();
    h.wait(MOBILE_UPLOAD_TTL_MS);
    await h.uploads.cleanupExpired();
    expect([h.spool(gone), h.spool(waiting)]).toEqual([false, true]);
    // A file that is gone cannot be queued: the phone still has it and can send it again.
    expect(await h.enqueue("again", { ...gone })).toMatchObject({ error: { code: -32602 } });
    await h.uploads.revokeDevice(viewer.deviceId, true);
    expect(h.spool(waiting)).toBe(true);
    await h.uploads.revokeDevice(viewer.deviceId);
    expect(h.spool(waiting)).toBe(false);
  } finally {
    await h.close();
  }
});

test("queued phone attachments survive Host restarts only for the original input", async () => {
  const h = await queueWithFiles();
  try {
    const file = await h.upload("waiting");
    const cancelled = await h.upload("cancelled");
    const draft = await h.upload("draft");
    await h.enqueue("waiting", file);
    await h.enqueue("cancelled", cancelled);
    h.remove("cancelled");
    await h.read();
    h.wait(25 * 60 * 60 * 1000);
    await h.restart();
    await h.read();
    await expect(h.deliver("cancelled", cancelled, "new-tab")).rejects.toThrow();
    await expect(h.deliver("draft", draft, "new-tab")).rejects.toThrow();
    await expect(h.deliver("other", file, "new-tab")).rejects.toThrow("another work input");
    const result = await h.deliver("waiting", file, "new-tab");
    expect(result.metas).toHaveLength(1);
    for (const claim of result.claims)
      await h.uploads.finalize(viewer.deviceId, claim.uploadId, claim.claimId);
    await h.restart();
    await expect(h.deliver("waiting", file, "new-tab")).rejects.toThrow();
  } finally {
    await h.close();
  }
});

test("a paired bot input passes only the Host binding to the selected writer and keeps one receipt",async()=>{
  const input={text:"检查一下",bot:{kind:"direct",profile:"qa"}};
  const h=fixture(undefined,{...intent,input});
  const reserve=h.deps.reserve;
  const dispatch=h.deps.dispatch;
  const binding={workspaceProfile:"qa",profileChoice:{kind:"profile" as const,name:"qa"}};
  h.deps.reserve=async(...args)=>({...await reserve(...args),bot:binding});
  h.deps.dispatch=async(command,token,authority)=>{
    const {bot,...original}=authority;
    expect(bot).toEqual(binding);
    return dispatch(command,token,original);
  };
  expect(await h.submit()).toEqual({result:{receipt:h.accepted}});
  expect(await h.submit()).toEqual({result:{receipt:h.accepted}});
  expect(h.calls.filter(c=>c==="dispatch")).toHaveLength(1);
  for(const injection of [
    {sessionBrief:"bad"},{sessionMessageTargets:[]},{workspaceProfile:"other"},
    {modelKey:"codex/other"},{nativeConnectionId:"other"},{modelTraceSource:"other"},
    {bot:{...input.bot,sessionId:"hidden"}},{bot:{kind:"reply",teamId:"bad"}},
  ]){
    expect(await h.submit({...intent,input:{...input,...injection}})).toMatchObject({error:{code:-32602}});
  }
});
