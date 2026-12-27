import { expect, test } from "bun:test";
import type { SessionV3Method, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, type Receiver, type SessionTransport } from "./index.js";

const main = { projectId: "project", sessionId: "main" };
const message = { operationId: "op", inputId: "in", text: "question" };
const child = "qchat-child";

class Wire implements SessionTransport {
  enabled = true;
  failSend = false;
  ended = false;
  replacement = child;
  granting?: Promise<void>;
  calls: { name: string; params: Record<string, unknown> }[] = [];
  receiver?: Receiver;
  constructor(private generation = 1) {}
  listen(receiver: Receiver) {
    this.receiver = receiver;
    return () => {};
  }
  sent(name: string) {
    return this.calls.filter((e) => e.name === name).map((e) => e.params);
  }
  async request<M extends SessionV3Method>(
    method: M,
    params: Record<string, unknown>,
  ): Promise<SessionV3Result<M>> {
    const name = method.split("/").pop()!;
    this.calls.push({ name, params });
    const { sessionId, projectId, operationId, inputId } = params;
    const hostId = "host";
    const receipt = { hostId, projectId, sessionId, operationId, inputId };
    if (name === "openQuickChat") await this.granting;
    const result = () => {
      switch (name) {
        case "initialize":
          return {
            hostId,
            sessionVersion: 3,
            capabilities: {
              methods: ["session-v2/sessions/open", "session-v2/sessions/changes"],
              inputReceipts: true,
              ordinaryInput: true,
              push: false,
              maxTurnsPage: 100,
              maxItemsPage: 200,
            },
          };
        case "inputCapabilities":
          return { hostId, drafts: true, goals: true, quickChat: this.enabled };
        case "openQuickChat":
          if (this.ended) throw Object.assign(Error("Ended"), { code: -32010 });
          return {
            hostId,
            projectId,
            sessionId,
            kind: "open",
            childSessionId: this.replacement,
            ref: "ref",
            viewId: this.generation + "-" + this.sent(name).length,
          };
        case "open":
          return {
            session: {
              hostId,
              sessionId,
              projectId: main.projectId,
              title: "session",
              kind: "work",
              source: { runtime: "native", origin: "desktop" },
              titleSource: "custom",
              createdAt: 0,
              lastActivityAt: 0,
              runState: "idle",
              settings: {},
              effective: {},
              pendingQuestions: 0,
              pendingApprovals: 0,
            },
            incarnation: "inc",
            watermark: 0,
            pending: { questions: [], approvals: [] },
            turns: [],
          };
        case "changes":
          return {
            reset: false,
            turns: [],
            items: [],
            removed: [],
            next: params.since,
            more: false,
          };
        case "submitInput":
          if (this.failSend) throw Error("reply lost");
          return { receipt: { ...receipt, status: "accepted", turnId: "physical" } };
        case "getInputReceipt":
          return { ...receipt, status: "missing" };
        case "stop":
          return { stopped: true };
        case "closeQuickChat":
          return { closed: true };
        default:
          throw Error(method);
      }
    };
    return result() as SessionV3Result<M>;
  }
}

async function setup(wire = new Wire()) {
  const client = new SessionClient({ profile: "mobile", clock: { schedule: () => () => {} } });
  await client.connect(wire, "device");
  await client.open(main.sessionId);
  return { client, wire };
}

test("the SDK keeps the parent selected and addresses only the granted child for watch, send and stop", async () => {
  const { client, wire } = await setup();
  const chat = await client.openQuickChat(main);
  if (chat.kind !== "open") throw Error("no view");
  await chat.watch();
  const reply = await chat.submit(message);
  expect(reply.receipt).toMatchObject({ sessionId: child, turnId: "physical" });
  expect(wire.sent("submitInput")).toEqual([
    {
      hostId: "host",
      sessionId: child,
      projectId: main.projectId,
      operationId: "op",
      inputId: "in",
      channel: "session",
      input: { text: message.text, target: { kind: "quickChat", ref: "ref" } },
    },
  ]);
  await chat.stop("physical");
  expect(wire.sent("stop")).toEqual([
    {
      hostId: "host",
      sessionId: child,
      projectId: main.projectId,
      expectedRunId: "physical",
      target: { kind: "quickChat", ref: "ref" },
    },
  ]);
  await chat.close();
  await chat.close();
  expect(wire.sent("closeQuickChat")).toHaveLength(1);
  await expect(chat.submit(message)).rejects.toThrow();
  expect(client.selectedSessionId).toBe("main");
  expect(wire.sent("open").map((p) => p.sessionId)).toEqual(["main", child]);
  expect(client.localInputs(child, main.projectId)).toHaveLength(0);
});

test("the same ref must be reattached before any child read or reconciliation, missing never resends", async () => {
  const { client, wire } = await setup();
  const chat = await client.openQuickChat(main);
  if (chat.kind !== "open") throw Error("no view");
  await chat.watch();
  wire.failSend = true;
  await expect(chat.submit(message)).rejects.toThrow();
  wire.receiver!.disconnected();
  const next = new Wire(2);
  await client.connect(next, "device");
  expect(next.sent("openQuickChat")).toEqual([{ hostId: "host", ...main, ref: "ref" }]);
  const resume = next.calls.findIndex((c) => c.name === "openQuickChat");
  expect(next.calls.findIndex((c) => c.params.sessionId === child)).toBeGreaterThan(resume);
  expect(next.sent("getInputReceipt")).toHaveLength(1);
  expect((await chat.submit(message)).receipt.status).toBe("unknown");
  expect(next.sent("submitInput")).toHaveLength(0);
  await chat.close();
  expect(next.sent("closeQuickChat")[0]).toMatchObject({ ref: "ref", viewId: "2-1" });
});

test("no capability, mismatched binding or parent revocation can fall back to an ordinary send", async () => {
  const old = new Wire();
  old.enabled = false;
  const { client } = await setup(old);
  expect(await client.openQuickChat(main)).toEqual({ kind: "unsupported", operation: "quickChat" });
  expect(old.sent("openQuickChat")).toHaveLength(0);
  const next = new Wire(2);
  await client.connect(next, "device");
  const chat = await client.openQuickChat(main);
  if (chat.kind !== "open") throw Error("no view");
  await chat.watch();
  client.revoke(main.sessionId);
  await expect(chat.submit(message)).rejects.toThrow();
  expect(next.sent("submitInput")).toHaveLength(0);
});

test("a refused quick chat opens again once the Host grants it anew, not from an earlier grant", async () => {
  const { client, wire } = await setup();
  client.revoke(child);
  const chat = await client.openQuickChat(main);
  if (chat.kind !== "open") throw Error("no view");
  expect((await chat.watch()).state.session?.sessionId).toBe(child);
  await chat.submit(message);
  const late = Promise.withResolvers<void>();
  wire.granting = late.promise;
  const opening = client.openQuickChat(main);
  while (wire.sent("openQuickChat").length < 2) await Bun.sleep(0);
  client.revoke(child);
  late.resolve();
  await expect(opening).rejects.toThrow();
  await expect(chat.watch()).rejects.toThrow();
  expect(wire.sent("closeQuickChat").map((p) => p.viewId)).toEqual(["1-2"]);
});

test("a retired view cannot attach to a replacement child on reconnect", async () => {
  for (const ended of [true, false]) {
    const { client, wire } = await setup();
    const chat = await client.openQuickChat(main);
    if (chat.kind !== "open") throw Error("no view");
    await chat.watch();
    wire.receiver!.disconnected();
    const next = new Wire(2);
    next.ended = ended;
    next.replacement = "qchat-replacement";
    await client.connect(next, "device");
    await expect(chat.submit(message)).rejects.toThrow();
    expect(next.sent("submitInput")).toHaveLength(0);
    expect(next.calls.some((c) => c.params.sessionId === child)).toBe(false);
    expect(client.selectedSessionId).toBe("main");
  }
});

test("two handles share one watch, closing one retains the other and removing scope drops both", async () => {
  const { client, wire } = await setup();
  const [one, two] = await Promise.all([client.openQuickChat(main), client.openQuickChat(main)]);
  if (one.kind !== "open" || two.kind !== "open") throw Error("no views");
  const [watch, sibling] = await Promise.all([one.watch(), two.watch()]);
  expect(sibling).toBe(watch);
  expect(wire.sent("open").filter((p) => p.sessionId === child)).toHaveLength(1);
  expect(await two.watch()).toBe(watch);
  await one.close();
  expect(await two.watch()).toBe(watch);
  await two.submit(message);
  expect(wire.sent("submitInput")).toHaveLength(1);
  client.retainProjects([]);
  client.retainProjects([main.projectId]);
  await expect(two.submit(message)).rejects.toThrow();
  expect(wire.sent("submitInput")).toHaveLength(1);
});
