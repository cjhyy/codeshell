import { describe, expect, test } from "bun:test";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  mobileInputAttachmentBatch,
  mobileFilePreview,
  mobileWorkspaceFile,
  mobilePrepareInputAttachments,
  sessionHistoryReadMethods,
  sessionHostInitialize,
  sessionV3,
  sessionV3Notifications,
} from "@cjhyy/code-shell-core/session-v2";
import { LocalInputError, MobileInputNotSent, MobileSessionReads } from "./mobileSessionReads";
import { listedWorkSessions } from "./useSessionApprovalBadges";

// A synthetic Session v3 Host behind the real phone reader. Every request is
// validated against the production schema; replies are validated too.
const hostId = "00000000-0000-4000-8000-000000000017";
const projectId = "project";
const sessionId = "work-fixture";
const dir = "session-v2/sessions/";
const row = (id = sessionId, extra: object = {}) => ({
  hostId,
  projectId,
  sessionId: id,
  kind: "work",
  source: { runtime: "native", origin: "mobile" },
  title: "Alpha",
  titleSource: "custom",
  createdAt: 1,
  lastActivityAt: 2,
  runState: "idle",
  settings: { model: "model-choice" },
  effective: { model: "model-live" },
  workspace: { root: "/fixture/root", kind: "main" },
  pendingQuestions: 0,
  pendingApprovals: 0,
  ...extra,
});
const item = (itemId: string, type: string, extra: object, ordinal = 2) => ({
  turnId: "turn",
  itemId,
  ordinal,
  ordinalInFrame: 0,
  updatedOrdinal: ordinal,
  status: "completed",
  source: { channel: "native" },
  type,
  ...extra,
});
const user = item("u", "userMessage", { text: { text: "refactor" } }, 1);
const answer = item("a", "agentMessage", { text: { text: "done" }, final: true }, 3);
const command = item("c", "commandExecution", { command: { text: "ls" } }, 2);
const turn = {
  turnId: "turn",
  ordinal: 1,
  updatedOrdinal: 3,
  status: "completed",
  stats: { operations: 1, subAgents: 0, byType: { commandExecution: 1 }, backgroundRunning: 0 },
  itemsView: "summary",
  firstUserItemId: "u",
  finalAgentItemId: "a",
  items: [user, answer],
};
const opened = (id = sessionId, turns: unknown[] = [turn], watermark = 3) => ({
  session: row(id),
  incarnation: "inc-a",
  turns,
  watermark,
  pending: { questions: [], approvals: [] },
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 8; i++) await tick();
};
type Read = Extract<MobileClientEvent, { type: "session.v2.read" }>;
type Payload = { result: unknown } | { error: { code: number; message: string } };
const fail = (code: number, message = "refused") => ({ error: { code, message } });

class Host {
  sent: MobileClientEvent[] = [];
  park = new Set<string>();
  held: Read[] = [];
  online = true;
  reads?: MobileSessionReads;
  answers: Record<string, (params: any) => Payload>;
  constructor(
    readonly push: boolean,
    helloHost = hostId,
    version = 3,
  ) {
    const ok = (result: unknown) => () => ({ result });
    let subscription = 0;
    this.answers = {
      initialize: () =>
        version === 3
          ? {
              result: sessionHostInitialize(
                3,
                helloHost,
                { inputReceipts: true, ordinaryInput: true },
                sessionHistoryReadMethods,
                { push },
                push,
              ),
            }
          : fail(-32020, "upgrade required"),
      "session-v2/projects/list": ok({ hostId, projects: [{ projectId, name: "P" }] }),
      [dir + "list"]: ok({ hostId, projectId, directoryVersion: 1, sessions: [row()] }),
      [dir + "readWorkspaceFile"]: ok({ status: "ok", text: "fixture" }),
      [dir + "open"]: (p) => ({ result: opened(p.sessionId) }),
      [dir + "subscribeDirectory"]: ok({
        subscriptionId: "directory",
        epoch: "d",
        directoryVersion: 1,
      }),
      [dir + "unsubscribeDirectory"]: ok({}),
      [dir + "subscribe"]: () => ({
        result: { subscriptionId: "body" + ++subscription, epoch: "b", watermark: 3 },
      }),
      [dir + "unsubscribe"]: ok({}),
      [dir + "changes"]: ok({
        reset: false,
        turns: [],
        items: [],
        removed: [],
        next: 3,
        more: false,
      }),
      "session-v2/items/list": ok({ data: [command] }),
      "session-v2/items/read": ok({
        data: [{ ...command, result: { text: "file\n" } }],
        missing: [],
      }),
      [dir + "submitInput"]: (p) => ({
        result: {
          receipt: {
            hostId,
            projectId: p.projectId,
            sessionId: p.sessionId,
            inputId: p.inputId,
            operationId: p.operationId,
            status: "accepted",
            turnId: "turn-2",
          },
        },
      }),
      [dir + "getInputReceipt"]: (p) => ({
        result: { ...p, status: "accepted", turnId: "turn-2" },
      }),
      [mobilePrepareInputAttachments]: (p) => ({
        result: p.uploads.map((upload: { clientId: string }, index: number) => ({
          clientId: upload.clientId,
          uploadId: String(index).repeat(32),
          putUrl: "/api/mobile/uploads/" + String(index).repeat(32),
          expiresAt: 10,
        })),
      }),
    };
  }
  send = (event: MobileClientEvent) => {
    if (!this.online) return false;
    this.sent.push(structuredClone(event));
    if (event.type !== "session.v2.read") return true;
    if (this.park.has(event.method)) this.held.push(event);
    else queueMicrotask(() => this.answer(event));
    return true;
  };
  schema(method: string) {
    if (method === dir + "readWorkspaceFile")
      return { params: mobileWorkspaceFile, result: mobileFilePreview };
    return method === mobilePrepareInputAttachments
      ? mobileInputAttachmentBatch
      : sessionV3[method as keyof typeof sessionV3];
  }
  answer(event: Read) {
    this.schema(event.method).params.parse(event.params);
    const reply = this.answers[event.method]?.(event.params) ?? fail(-32601, "missing");
    if ("result" in reply) this.schema(event.method).result.parse(reply.result);
    this.reads?.observe({
      type: "session.v2.reply",
      requestId: event.requestId,
      ...structuredClone(reply),
    } as MobileServerEvent);
  }
  release(method?: string) {
    const ready = this.held.filter((event) => !method || event.method === method);
    this.held = this.held.filter((event) => !ready.includes(event));
    for (const event of ready) this.answer(event);
  }
  methods() {
    return this.sent.flatMap((event) => (event.type === "session.v2.read" ? [event.method] : []));
  }
  count(method: string) {
    return this.methods().filter((name) => name === method).length;
  }
}

const auth = (device = "device-a", uploads = true) =>
  ({
    type: "auth.ok",
    device: { id: device, name: "Phone" },
    sessionReadHostId: hostId,
    workFilePreview: 1,
    ...(uploads && { workAttachmentUploads: 1 }),
  }) as Extract<MobileServerEvent, { type: "auth.ok" }>;
const clock = { schedule: () => () => {} };

function storage() {
  const store = new Map<string, string>();
  return {
    store,
    get: () => ({
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    }),
  };
}

async function fixture(push: boolean, host = new Host(push), kept = storage()) {
  const retries = new Map<() => void, number>();
  const reads = new MobileSessionReads(kept.get, {
    clock: {
      schedule(ms, callback) {
        if (ms !== 1500) retries.set(callback, ms);
        return () => void retries.delete(callback);
      },
    },
  });
  host.reads = reads;
  reads.connect(auth(), host.send);
  await settle();
  const binds: string[] = [];
  const unregistered: string[] = [];
  const select = (id = sessionId, bound = true) =>
    reads.select(
      id,
      () => unregistered.push(id),
      () => {
        binds.push(id);
        return bound;
      },
    );
  return { reads, host, binds, unregistered, select, kept, retries };
}

for (const push of [true, false]) {
  describe(`phone work Session reader over v3, push=${push}`, () => {
    test("a ready handshake loads the directory once; a repeated auth.ok on one socket keeps it", async () => {
      const { reads, host } = await fixture(push);
      try {
        expect(host.count("initialize")).toBe(1);
        expect(host.count("session-v2/projects/list")).toBe(1);
        expect(reads.getSnapshot().sessions.map((s) => s.sessionId)).toEqual([sessionId]);
        reads.connect(auth(), host.send);
        await settle();
        expect(host.count("initialize")).toBe(1);
        expect(host.methods()).not.toContain(dir + "open");
        expect(
          host.methods().some((m) => m === "session-v2/resolve" || m.includes("readOutput")),
        ).toBe(false);
      } finally {
        reads.disconnect(true);
      }
    });

    test("authorized messages paint before both opening barriers but stay unbound", async () => {
      const { reads, host, select, binds } = await fixture(push);
      try {
        if (push) host.park.add(dir + "subscribe");
        const first = select();
        await settle();
        expect(reads.getSnapshot().selection?.session?.visibleItems).toHaveLength(2);
        expect(reads.isBound(sessionId)).toBe(!push);
        host.park.clear();
        host.release();
        await first;
        reads.deselect();
        host.park.add(dir + "changes");
        // Polling now issues its row read alongside the delta. Hold both barriers.
        if (!push) host.park.add(dir + "open");
        const next = select();
        await settle();
        expect(reads.getSnapshot().selection?.session?.visibleItems).toHaveLength(2);
        expect(reads.getSnapshot().selection?.phase).toBe("loading");
        expect(reads.isBound(sessionId)).toBe(false);
        host.park.clear();
        host.park.add(dir + (push ? "subscribe" : "open"));
        host.release(dir + "changes");
        await settle();
        expect(host.held.map((event) => event.method)).toEqual([
          dir + (push ? "subscribe" : "open"),
        ]);
        expect(reads.getSnapshot().selection?.session?.visibleItems).toHaveLength(2);
        expect(binds).toEqual([sessionId]);
        expect(reads.isBound(sessionId)).toBe(false);
        host.release();
        await next;
        expect(reads.isBound(sessionId)).toBe(true);
      } finally {
        reads.disconnect(true);
      }
    });

    test("a revoked selection drops the preview even if its delta arrives later", async () => {
      const { reads, host, select } = await fixture(push);
      await select();
      reads.deselect();
      host.park.add(dir + "changes");
      const next = select();
      await settle();
      expect(reads.getSnapshot().selection?.session?.visibleItems).toHaveLength(2);
      reads.disconnect(true);
      expect(reads.getSnapshot().selection?.session).toBeUndefined();
      host.release();
      await next;
      expect(reads.getSnapshot().selection?.session).toBeUndefined();
    });

    test("opening shows loading, then the summary first page, and binds once per socket", async () => {
      const { reads, host, select, binds } = await fixture(push);
      try {
        host.park.add(dir + "open");
        const opening = select();
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({ sessionId, phase: "loading" });
        expect(binds).toEqual([]);
        host.release(dir + "open");
        await opening;
        await settle();
        const selection = reads.getSnapshot().selection!;
        expect(selection.phase).toBe("ready");
        expect(selection.session?.phase).toBe("ready");
        expect(selection.cwd).toBe("/fixture/root");
        expect(binds).toEqual([sessionId]);
        const open = host.sent.find(
          (e) => e.type === "session.v2.read" && e.method === dir + "open",
        );
        expect(open).toMatchObject({ params: { initialTurnsPage: { itemsView: "summary" } } });
        expect(
          host.sent.flatMap((e) =>
            e.type === "session.v2.read" && e.method === dir + "subscribe" ? [e.params.view] : [],
          ),
        ).toEqual(push ? ["summary"] : []);
      } finally {
        reads.disconnect(true);
      }
    });

    test("a failed open offers a retry that loads again and succeeds; it never invites a first message", async () => {
      const { reads, host, select } = await fixture(push);
      try {
        host.answers[dir + "open"] = () => fail(-32603, "Journal unavailable");
        await select();
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({
          phase: "error",
          error: "Journal unavailable",
        });
        expect(reads.getSnapshot().selection?.session).toBeUndefined();
        host.answers[dir + "open"] = (p) => ({ result: opened(p.sessionId) });
        host.park.add(dir + "open");
        reads.retry();
        await settle();
        expect(reads.getSnapshot().selection?.phase).toBe("loading");
        host.release(dir + "open");
        await settle();
        expect(reads.getSnapshot().selection?.phase).toBe("ready");
        expect(reads.getSnapshot().selection?.session?.turns).toHaveLength(1);
      } finally {
        reads.disconnect(true);
      }
    });

    test("a failed open recovers without a tap once the Host answers again", async () => {
      const { reads, host, select, binds, retries } = await fixture(push);
      try {
        host.answers[dir + "open"] = () => fail(-32603, "Journal unavailable");
        await select();
        await settle();
        expect(reads.getSnapshot().selection?.phase).toBe("error");
        host.answers[dir + "open"] = (p) => ({ result: opened(p.sessionId) });
        expect([...retries.values()]).toEqual([2000]);
        const [again] = retries.keys();
        retries.delete(again!);
        again!();
        await settle();
        await settle();
        expect(reads.getSnapshot().selection?.phase).toBe("ready");
        expect(reads.getSnapshot().selection?.error).toBeUndefined();
        expect(binds).toEqual([sessionId]);
        expect(retries.size).toBe(0);
      } finally {
        reads.disconnect(true);
      }
    });

    test("a refused Session outside the directory is unregistered; a listed one is denied", async () => {
      const { reads, host, select, unregistered } = await fixture(push);
      try {
        host.answers[dir + "open"] = () => fail(-32010, "Session access revoked");
        await select("unknown-id");
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({
          sessionId: "unknown-id",
          phase: "unregistered",
        });
        expect(unregistered).toEqual(["unknown-id"]);
        await select(sessionId);
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({ sessionId, phase: "denied" });
        expect(unregistered).toEqual(["unknown-id"]);
        expect(reads.getSnapshot().sessions).toEqual([]);
      } finally {
        reads.disconnect(true);
      }
    });

    test("a refused Session the directory lists again opens when it is chosen again", async () => {
      const { reads, host, select } = await fixture(push);
      try {
        const open = host.answers[dir + "open"];
        host.answers[dir + "open"] = () => fail(-32010, "Session access revoked");
        await select();
        await settle();
        expect(reads.getSnapshot().selection?.phase).toBe("denied");
        expect(reads.getSnapshot().sessions).toEqual([]);
        host.answers[dir + "open"] = open;
        await reads.refreshCatalog();
        expect(reads.getSnapshot().sessions.map((s) => s.sessionId)).toEqual([sessionId]);
        // Choosing a row drops the earlier selection first.
        reads.deselect();
        await select();
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({ sessionId, phase: "ready" });
        expect(reads.getSnapshot().selection?.session?.turns).toHaveLength(1);
      } finally {
        reads.disconnect(true);
      }
    });

    test("an empty Session and a registered one without content are distinct from failure", async () => {
      const { reads, host, select } = await fixture(push);
      try {
        host.answers[dir + "open"] = (p) => ({ result: opened(p.sessionId, [], 3) });
        await select();
        await settle();
        expect(reads.getSnapshot().selection?.session?.phase).toBe("empty");
        host.answers[dir + "open"] = (p) => ({ result: opened(p.sessionId, [], 0) });
        await select("second");
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({
          sessionId: "second",
          phase: "ready",
        });
        expect(reads.getSnapshot().selection?.session?.phase).toBe("unpublished");
      } finally {
        reads.disconnect(true);
      }
    });

    test("a reply for an earlier selection cannot replace a newer one", async () => {
      const { reads, host, select, binds } = await fixture(push);
      try {
        host.park.add(dir + "open");
        void select("first");
        await settle();
        host.park.delete(dir + "open");
        await select("second");
        await settle();
        host.release(dir + "open");
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({
          sessionId: "second",
          phase: "ready",
        });
        expect(binds).toEqual(["second"]);
      } finally {
        reads.disconnect(true);
      }
    });

    test("a reconnect keeps the shown Session, binds it again and opens it only through the client", async () => {
      const { reads, select, binds } = await fixture(push);
      try {
        await select();
        await settle();
        reads.disconnect();
        expect(reads.getSnapshot().selection?.phase).toBe("ready");
        expect(reads.getSnapshot().selection?.session?.turns).toHaveLength(1);
        await expect(reads.inputScope(sessionId)).rejects.toBeInstanceOf(LocalInputError);
        const next = new Host(push);
        next.reads = reads;
        reads.connect(auth(), next.send);
        await settle();
        expect(next.count("initialize")).toBe(1);
        expect(next.count(dir + "open") + next.count(dir + "changes")).toBeGreaterThan(0);
        expect(binds).toEqual([sessionId, sessionId]);
        expect(reads.getSnapshot().selection?.phase).toBe("ready");
      } finally {
        reads.disconnect(true);
      }
    });

    test("work input carries its scope, survives a restart as a receipt key and expires on reconnect", async () => {
      const kept = storage();
      const { reads, host, select } = await fixture(push, new Host(push), kept);
      try {
        await select();
        await settle();
        const scope = await reads.inputScope(sessionId);
        expect(scope).toEqual({ hostId, projectId, sessionId });
        const tickets = await reads.prepareInputUploads(
          scope,
          "input-1",
          [{ clientId: "c1", name: "a.png", mime: "image/png", size: 3 }],
          {},
        );
        expect(tickets?.map((t) => t.clientId)).toEqual(["c1"]);
        const receipt = await reads.submitInput(scope, "input-1", {
          text: "hello",
          attachments: [],
        });
        expect(receipt.status).toBe("accepted");
        const submit = host.sent.find(
          (e) => e.type === "session.v2.read" && e.method === dir + "submitInput",
        );
        expect(submit).toMatchObject({
          params: { channel: "mobile", inputId: "input-1", projectId },
        });
        expect([...kept.store.keys()]).toContain(`cs.sessionInputAttempts.${hostId}.device-a`);
        reads.disconnect();
        await settle();
        expect(() => reads.assertInputScope(scope)).toThrow(MobileInputNotSent);
      } finally {
        reads.disconnect(true);
      }
      const again = await fixture(push, new Host(push), kept);
      try {
        expect(await again.reads.recoverInput(sessionId, "input-1")).toMatchObject({
          status: "accepted",
        });
        expect(again.host.count(dir + "getInputReceipt")).toBe(1);
      } finally {
        again.reads.disconnect(true);
      }
    });

    test("a fresh Session accepts its first input without opening, then opens once registered", async () => {
      const { reads, host, select } = await fixture(push);
      try {
        reads.pinDraftTarget("fresh-id", { projectId, cwd: "/fixture/root" });
        await select("fresh-id");
        await settle();
        expect(reads.getSnapshot().selection).toMatchObject({
          sessionId: "fresh-id",
          phase: "fresh",
        });
        expect(host.count(dir + "open")).toBe(0);
        const scope = await reads.inputScope("fresh-id", reads.getSnapshot().draftTarget!.key);
        host.park.add(dir + "submitInput");
        host.park.add(dir + "open");
        const sending = reads.submitInput(scope, "first", { text: "start", attachments: [] });
        await settle();
        expect(reads.getSnapshot().selection?.firstInput).toMatchObject({
          status: "sending",
          clientMessageId: "first",
          input: { text: "start" },
        });
        host.release(dir + "submitInput");
        await sending;
        await settle();
        expect(host.count(dir + "open")).toBe(1);
        expect(reads.getSnapshot().selection?.firstInput?.status).toBe("accepted");
        expect(reads.isBound("fresh-id")).toBe(false);
        host.release();
        await settle();
        expect(reads.getSnapshot().selection?.firstInput).toBeUndefined();
        expect(reads.getSnapshot().selection).toMatchObject({
          sessionId: "fresh-id",
          phase: "ready",
        });
      } finally {
        reads.disconnect(true);
      }
    });

    test("opening a turn lists its items with deferred output and reading an item fetches it", async () => {
      const { reads, host, select } = await fixture(push);
      try {
        await select();
        await settle();
        await reads.expand("turn");
        await settle();
        const list = host.sent.find(
          (e) => e.type === "session.v2.read" && e.method === "session-v2/items/list",
        );
        expect(list).toMatchObject({ params: { turnId: "turn", deferOutput: true } });
        expect(reads.getSnapshot().selection?.session?.expanded).toEqual(["turn"]);
        const read = await reads.readItem("turn", "c");
        expect(read).toMatchObject({ itemId: "c", result: { text: "file\n" } });
        const file = await reads.readFile(
          { sessionId, turnId: "turn", itemId: "a" },
          "/fixture/root",
          "a.md",
        );
        expect(file).toEqual({ status: "ok", text: "fixture" });
        expect(host.sent).toContainEqual(
          expect.objectContaining({
            method: dir + "readWorkspaceFile",
            params: {
              hostId,
              projectId,
              sessionId,
              turnId: "turn",
              itemId: "a",
              workspace: "/fixture/root",
              target: "a.md",
            },
          }),
        );
        // Ended access asks for another action than a file that cannot be read now.
        for (const [code, status] of [
          [-32010, "denied"],
          [-32603, "unavailable"],
        ] as const) {
          host.answers[dir + "readWorkspaceFile"] = () => fail(code);
          expect(
            await reads.readFile(
              { sessionId, turnId: "turn", itemId: "a" },
              "/fixture/root",
              "a.md",
            ),
          ).toEqual({ status });
        }
      } finally {
        reads.disconnect(true);
      }
    });
  });
}

test("an older Host or another Host is refused with nothing read and no retired keys kept", async () => {
  for (const [host, status] of [
    [new Host(true, hostId, 2), "upgrade"],
    [new Host(true, "00000000-0000-4000-8000-000000000018"), "denied"],
  ] as const) {
    const kept = storage();
    kept.store.set("cs.sessionReadCheckpoints", "[]");
    kept.store.set("cs.sessionReadHost", "{}");
    const { reads, select } = await fixture(true, host, kept);
    try {
      expect(host.methods()).toEqual(["initialize"]);
      expect(reads.getSnapshot().status).toBe(status);
      expect(listedWorkSessions(reads.getSnapshot(), [])).toEqual([]);
      expect([...kept.store.keys()]).toEqual([]);
      await select();
      expect(reads.getSnapshot().selection?.phase).toBe(status);
      expect(host.methods()).toEqual(["initialize"]);
    } finally {
      reads.disconnect(true);
    }
  }
});

test("partial results survive a busy project, and a successful empty retry ends loading", async () => {
  const host = new Host(true);
  host.answers["session-v2/projects/list"] = () => ({
    result: {
      hostId,
      projects: [
        { projectId, name: "A" },
        { projectId: "other", name: "B" },
      ],
    },
  });
  const list = dir + "list";
  host.park.add(list);
  const { reads } = await fixture(true, host);
  try {
    const loading = reads.refreshCatalog();
    expect(host.held).toHaveLength(2);
    host.answer(host.held.shift()!);
    await settle();
    expect(reads.getSnapshot().sessions).toHaveLength(1);
    expect(reads.getSnapshot().catalogLoading).toBe(true);
    expect(reads.getSnapshot().status).toBeUndefined();
    host.answers[list] = () => fail(-32012, "busy");
    host.release();
    await loading;
    expect(reads.getSnapshot().catalogLoading).toBeFalsy();
    expect(reads.getSnapshot().sessions).toHaveLength(1);
    expect(reads.getSnapshot().status).toBe("error");

    host.park.clear();
    host.answers[list] = ({ projectId }) => ({
      result: { hostId, projectId, directoryVersion: 2, sessions: [] },
    });
    await reads.refreshCatalog();
    expect(reads.getSnapshot().status).toBeUndefined();
    expect(reads.getSnapshot().catalogLoading).toBeFalsy();
    expect(reads.getSnapshot().sessions).toEqual([]);
  } finally {
    reads.disconnect(true);
  }
});

test("a directory read failure marks the reader and the next success clears it", async () => {
  const host = new Host(false);
  host.answers["session-v2/projects/list"] = () => fail(-32012, "busy");
  const { reads } = await fixture(false, host);
  try {
    expect(reads.getSnapshot().status).toBe("error");
    host.answers["session-v2/projects/list"] = () => ({
      result: { hostId, projects: [{ projectId, name: "P" }] },
    });
    await reads.refreshCatalog();
    expect(reads.getSnapshot().status).toBeUndefined();
    expect(reads.getSnapshot().sessions).toHaveLength(1);
  } finally {
    reads.disconnect(true);
  }
});

test("a busy live subscription after input recovers on the same phone without another send", async () => {
  const { reads, host, select, binds, retries } = await fixture(true);
  try {
    await select();
    const scope = await reads.inputScope(sessionId);
    await reads.submitInput(scope, "mobile-1", { text: "one", permissionMode: "default" });
    const subscribe = host.answers[dir + "subscribe"]!;
    let attempts = 0;
    host.answers[dir + "subscribe"] = (p) =>
      ++attempts <= 2 ? fail(-32012, "busy") : subscribe(p);
    const refresh = reads.refresh();
    for (const ms of [50, 100]) {
      await settle();
      expect([...retries.values()]).toEqual([ms]);
      const [resume] = retries.keys();
      retries.delete(resume);
      resume();
    }
    await refresh;
    expect(attempts).toBe(3);
    expect(reads.getSnapshot().selection?.session?.error).toBeUndefined();
    expect(host.count(dir + "submitInput")).toBe(1);
    expect(binds).toEqual([sessionId]);
  } finally {
    reads.disconnect();
  }
});

test("a busy refresh cannot follow the phone to a different selection", async () => {
  const { reads, host, select, retries } = await fixture(true);
  try {
    await select();
    const subscribe = host.answers[dir + "subscribe"]!;
    let attempts = 0;
    host.answers[dir + "subscribe"] = (p) =>
      p.sessionId === sessionId ? fail(-32012, String(++attempts)) : subscribe(p);
    const pending = reads.refresh();
    await settle();
    expect([...retries.values()]).toEqual([50]);
    await select("other");
    await pending;
    expect(retries.size).toBe(0);
    expect(attempts).toBe(1);
    expect(reads.isBound("other")).toBe(true);
  } finally {
    reads.disconnect();
  }
});

test("a lost connection keeps the open Session, its content and its draft; a sign-out ends them", async () => {
  const { reads, host, select } = await fixture(true);
  await select();
  reads.pinDraftTarget(sessionId, { projectId });
  const before = reads.getSnapshot();
  expect(before.draftAuthority).toBeDefined();
  const seen: unknown[] = [];
  const off = reads.subscribe(() => {
    const { draftAuthority, draftTarget, selection, sessions } = reads.getSnapshot();
    seen.push([
      draftAuthority,
      draftTarget?.key,
      selection?.phase,
      selection?.session?.turns.length,
      sessions.length,
    ]);
  });
  reads.disconnect();
  // What is shown keeps its owner, but nothing may be written without a connection.
  expect(reads.authorityKey()).toBeUndefined();
  reads.connect(auth(), host.send);
  await settle();
  off();
  const shown = [before.draftAuthority, before.draftTarget?.key, "ready", 1, 1];
  expect(seen.length).toBeGreaterThan(1);
  for (const state of seen) expect(state).toEqual(shown);
  reads.disconnect(true);
  expect(reads.getSnapshot().draftAuthority).toBeUndefined();
  expect(reads.getSnapshot().draftTarget).toBeUndefined();
});

test("a draft belongs to one Host and device; another device drops it and the selection", async () => {
  const { reads, host, select } = await fixture(true);
  try {
    await select();
    await settle();
    const key = reads.getSnapshot().draftTarget?.key;
    expect(key).toBeDefined();
    reads.connect(auth("device-b"), host.send);
    await settle();
    expect(reads.getSnapshot().draftTarget).toBeUndefined();
    expect(reads.getSnapshot().selection?.phase).toBe("denied");
    await expect(reads.inputScope(sessionId, key)).rejects.toBeInstanceOf(LocalInputError);
  } finally {
    reads.disconnect(true);
  }
});

test("before the reader is ready a selection waits without sending and loads after the handshake", async () => {
  const host = new Host(true);
  host.park.add("initialize");
  const reads = new MobileSessionReads(storage().get, { clock });
  host.reads = reads;
  try {
    reads.connect(auth(), host.send);
    await settle();
    void reads.select(
      sessionId,
      () => {},
      () => true,
    );
    await settle();
    expect(reads.getSnapshot().selection?.phase).toBe("loading");
    expect(host.methods()).toEqual(["initialize"]);
    await expect(reads.inputScope(sessionId)).rejects.toBeInstanceOf(LocalInputError);
    host.release();
    await settle();
    expect(reads.getSnapshot().selection?.phase).toBe("ready");
  } finally {
    reads.disconnect(true);
  }
});

test("revocation clears rows, selection and draft and ignores later frames", async () => {
  const { reads, select } = await fixture(true);
  try {
    await select();
    await settle();
    reads.disconnect(true);
    reads.observe({
      type: "session.v2.notification",
      method: "session-v2/session/upserted",
      params: sessionV3Notifications["session-v2/session/upserted"].parse({
        subscriptionId: "directory",
        n: 1,
        directoryVersion: 2,
        session: row(sessionId, { title: "Late" }),
      }),
    } as MobileServerEvent);
    await settle();
    expect(reads.getSnapshot()).toMatchObject({ sessions: [], projects: [] });
    expect(reads.getSnapshot().selection?.phase).toBe("disconnected");
    expect(reads.getSnapshot().draftTarget).toBeUndefined();
  } finally {
    reads.disconnect(true);
  }
});

test("listed rows come only from the directory with the next turn's model", async () => {
  const { reads } = await fixture(true);
  try {
    const [listed] = listedWorkSessions(reads.getSnapshot(), [
      { id: projectId, path: "/p" },
    ] as never);
    expect(listed).toMatchObject({
      id: sessionId,
      model: "model-choice",
      settings: { model: "model-choice" },
      effective: { model: "model-live" },
      cwd: "/fixture/root",
    });
  } finally {
    reads.disconnect(true);
  }
});

test("directory pushes set and clear badges without another list request", async () => {
  const updates: string[][] = [];
  const host = new Host(true);
  const reads = new MobileSessionReads(
    storage().get,
    { clock },
    {
      mark: () => 1,
      snapshot(ids) {
        updates.push(ids);
        return false;
      },
    },
  );
  host.reads = reads;
  reads.connect(auth(), host.send);
  try {
    await settle();
    const before = host.count(dir + "list");
    for (const n of [1, 2]) {
      reads.observe({
        type: "session.v2.notification",
        method: "session-v2/session/upserted",
        params: sessionV3Notifications["session-v2/session/upserted"].parse({
          subscriptionId: "directory",
          n,
          directoryVersion: n + 1,
          session: row(sessionId, { pendingApprovals: n === 1 ? 1 : 0 }),
        }),
      } as MobileServerEvent);
      await settle();
      expect(updates.at(-1)).toEqual(n === 1 ? [sessionId] : []);
    }
    expect(host.count(dir + "list")).toBe(before);
  } finally {
    reads.disconnect(true);
  }
});

test("project removal retires an open input scope and held changes, including on a cold phone", async () => {
  const { reads, host, select, kept } = await fixture(false);
  try {
    await select();
    const scope = await reads.inputScope(sessionId);
    await reads.refresh();
    reads.assertInputScope(scope);
    host.park.add(dir + "changes");
    const outstanding = reads.refresh();
    await settle();
    expect(host.held).toHaveLength(1);
    host.answers["session-v2/projects/list"] = () => ({ result: { hostId, projects: [] } });
    await reads.refreshCatalog();
    host.release();
    await outstanding;
    expect(reads.getSnapshot().selection?.phase).toBe("denied");
    expect(reads.getSnapshot().selection?.session).toBeUndefined();
    await expect(reads.submitInput(scope, "revoked", { task: "ignored" })).rejects.toThrow();
    expect(host.count(dir + "submitInput")).toBe(0);
    expect(kept.store.has("cs.sessionReadCheckpoints")).toBe(false);
    const cold = await fixture(false, host, kept);
    expect(cold.reads.getSnapshot().sessions).toEqual([]);
    cold.reads.disconnect(true);
  } finally {
    reads.disconnect(true);
  }
});

test("phone Quick Chat rebinds the parent before reattaching and never resends an uncertain question", async () => {
  const { host, reads, select } = await fixture(true);
  const child = "qchat-host-phone";
  const install = (target: Host) => {
    target.answers[dir + "inputCapabilities"] = () => ({
      result: { hostId, drafts: false, goals: true, quickChat: true },
    });
    target.answers[dir + "openQuickChat"] = () => ({
      result: {
        kind: "open",
        hostId,
        projectId,
        sessionId,
        childSessionId: child,
        viewId: "phone",
        ref: "original",
      },
    });
    target.answers[dir + "closeQuickChat"] = () => ({ result: { closed: true } });
    target.answers[dir + "stop"] = () => ({ result: { stopped: true } });
  };
  install(host);
  try {
    await expect(reads.openQuickChat(sessionId, () => true)).rejects.toThrow();
    await select();
    const panel = await reads.openQuickChat(sessionId, () => true);
    if (panel?.kind !== "open") throw Error("missing Quick Chat");
    expect(panel.view.state.session?.sessionId).toBe(child);
    expect(reads.getSnapshot().selection?.sessionId).toBe(sessionId);
    host.park.add(dir + "submitInput");
    const send = panel.submit("question", "hi").catch(() => undefined);
    await settle();
    expect(host.held[0]?.params).toMatchObject({
      sessionId: child,
      channel: "session",
      input: { text: "hi", target: { kind: "quickChat", ref: "original" } },
    });
    reads.disconnect();
    await send;
    const replacement = new Host(true);
    replacement.reads = reads;
    install(replacement);
    reads.connect(auth(), replacement.send);
    await settle();
    const operations = replacement.sent.map((e) =>
      e.type === "session.v2.read" ? e.method : e.type,
    );
    const bind = operations.indexOf("session.select");
    const attach = operations.indexOf((dir + "openQuickChat") as Read["method"]);
    expect(bind).toBeGreaterThanOrEqual(0);
    expect(attach).toBeGreaterThan(bind);
    expect(replacement.sent[attach]).toMatchObject({
      params: { sessionId, projectId, ref: "original" },
    });
    expect(replacement.count(dir + "submitInput")).toBe(0);
    expect(replacement.count(dir + "getInputReceipt")).toBe(1);
    expect(reads.isBound(sessionId)).toBe(true);
    expect(panel.current()).toBe(true);
    await panel.stop("turn-2");
    expect(replacement.sent.at(-1)).toMatchObject({
      params: { sessionId: child, expectedRunId: "turn-2" },
    });
    await panel.close();
    expect(replacement.count(dir + "closeQuickChat")).toBe(1);
    expect(reads.getSnapshot().selection?.sessionId).toBe(sessionId);
  } finally {
    reads.disconnect();
  }
});

test("CLI room browser watches v3 independently, expands and reads details without changing selection", async () => {
  const { reads, host, select, binds } = await fixture(true);
  try {
    await select();
    const room = "room-room_abc_123";
    host.answers[dir + "open"] = (p) => ({
      result: {
        ...opened(p.sessionId),
        session: row(p.sessionId, {
          source: { runtime: "codex", origin: "cli-room" },
          link: "observing",
        }),
      },
    });
    const watch = reads.watchRoom(room);
    const view = await watch.ready;
    expect(view.state.session?.link).toBe("observing");
    expect(view.state.turns[0]?.turnId).toBe("turn");
    await view.expand("turn");
    expect((await view.readItems({ turnId: "turn", itemIds: ["c"] })).data[0]).toMatchObject({
      result: { text: "file\n" },
    });
    expect(host.methods()).toContain("session-v2/items/list");
    expect(
      host.sent.some(
        (event) =>
          event.type === "session.v2.read" &&
          event.method === dir + "subscribe" &&
          (event.params as { sessionId: string }).sessionId === room,
      ),
    ).toBe(true);
    const beforeClose = host.count(dir + "unsubscribe");
    expect(reads.getSnapshot().selection?.sessionId).toBe(sessionId);
    expect(binds).toEqual([sessionId]);
    watch.close();
    await settle();
    expect(host.count(dir + "unsubscribe")).toBe(beforeClose + 1);
    expect(reads.isBound(sessionId)).toBe(true);
  } finally {
    reads.disconnect();
  }
});
test.each(["reconnect", "reload", "accepted", "unknown", "retired port", "changed payload"])(
  "phone claimed queue retry checks the saved input and receipt (%s)",
  async (scenario) => {
    const kept = storage();
    const first = await fixture(true, new Host(true), kept);
    await first.select();
    await settle();
    const id = "queued-message";
    const payload = { text: "from phone", attachments: [] };
    const submit = dir + "submitInput";
    const lookup = dir + "getInputReceipt";
    first.host.park.add(submit);
    const pending = first.reads
      .submitInput(await first.reads.inputScope(sessionId), id, payload)
      .catch(() => {});
    await settle();
    expect(first.host.count(submit)).toBe(1);
    first.reads.disconnect();
    await pending;
    let proof = "missing";
    const host = new Host(true);
    host.answers[lookup] = (p) => ({
      result: { ...p, status: proof, ...(proof === "accepted" && { turnId: "late" }) },
    });
    host.answers[dir + "queue"] = ({ action }) => ({
      result: {
        hostId,
        sessionId,
        generation: "g",
        version: action.expected + 1,
        paused: false,
        ...(action.kind === "claim" && { token: "held" }),
        items: [
          {
            id,
            inputId: id,
            mine: true,
            text: payload.text,
            payload,
            createdAt: 1,
            status: action.kind === "claim" ? "unconfirmed" : "queued",
          },
        ],
      },
    });
    const page = scenario === "reconnect" ? first : await fixture(true, host, kept);
    const { reads } = page;
    try {
      if (page === first) {
        host.reads = reads;
        reads.connect(auth(), host.send);
        await settle();
      }
      await page.select();
      await settle();
      const scope = await reads.inputScope(sessionId);
      const run = () => reads.submitInput(scope, id, payload);
      expect((await reads.recoverInput(sessionId, id))?.status).toBe("missing");
      expect(host.count(submit)).toBe(0);
      const client = reads.queueClient;
      await client.queue(sessionId, { kind: "retry", id, generation: "g", expected: 1 });
      await run().catch(() => {});
      expect(host.count(submit)).toBe(0);
      await client.queue(sessionId, {
        kind: "claim",
        mode: "send",
        id,
        generation: "g",
        expected: 2,
      });
      const before = host.count(lookup);
      if (scenario === "retired port") {
        reads.disconnect();
        reads.connect(auth(), host.send);
        await settle();
        await run().catch(() => {});
      } else if (scenario === "changed payload") {
        await expect(reads.submitInput(scope, id, { text: "different" })).rejects.toThrow();
      } else {
        if (scenario === "accepted" || scenario === "unknown") proof = scenario;
        expect((await run()).status).toBe(proof === "unknown" ? "unknown" : "accepted");
        expect(host.count(lookup)).toBe(before + 1);
        proof = "missing";
        await run().catch(() => {});
      }
      expect(host.count(submit)).toBe(["reconnect", "reload"].includes(scenario) ? 1 : 0);
    } finally {
      reads.disconnect(true);
      if (page !== first) first.reads.disconnect(true);
    }
  },
);

test("a picked model becomes the Session's own only while nobody changed it to another one", async () => {
  const { MobileModelMoved } = await import("./mobileSessionReads.js");
  const host = new Host(true);
  let model: string | undefined = "first";
  const write = dir + "updateSettings";
  host.answers[dir + "open"] = (p) => ({
    result: { ...opened(p.sessionId), session: row(p.sessionId, { settings: { model } }) },
  });
  host.answers[write] = (p) => {
    model = p.model;
    return { result: { settings: { model }, effective: { model }, directoryVersion: 2 } };
  };
  const { reads, select } = await fixture(true, host);
  const writes = () =>
    host.sent.flatMap((e) =>
      e.type === "session.v2.read" && e.method === write ? [e.params] : [],
    );
  try {
    await select();
    await settle();
    const scope = await reads.inputScope(sessionId);
    await reads.saveModel(scope, "second", "first");
    expect(writes()).toMatchObject([{ sessionId, model: "second", effort: null }]);
    // A retry, or somebody who chose the same one: nothing to write.
    await reads.saveModel(scope, "second", "first");
    expect(writes()).toHaveLength(1);
    // The Desktop moved it to a third one, which the pushed row here does not show yet.
    model = "third";
    const moved = await reads.saveModel(scope, "fourth", "second").catch((e) => e);
    expect(moved).toBeInstanceOf(MobileModelMoved);
    expect(moved.model).toBe("third");
    expect(writes()).toHaveLength(1);
    // A Host of version 3 does not know the expected model and must not be sent it.
    expect(writes()[0]).not.toHaveProperty("expectedModel");
    // Without the write the message must not leave either.
    host.answers[write] = () => fail(-32603);
    const failed = await reads.saveModel(scope, "fourth", "third").catch((e) => e);
    expect(failed).toBeInstanceOf(MobileInputNotSent);
    expect(failed.key).toBe("mobile.notice.modelNotSaved");
    // The write arrived and only its answer was lost: the row proves it.
    host.answers[write] = (p) => {
      model = p.model;
      return fail(-32603);
    };
    await reads.saveModel(scope, "fourth", "third");
  } finally {
    reads.disconnect(true);
  }
});

function visibility(reads: MobileSessionReads, visible: boolean, n: number, extra = {}) {
  const common = { subscriptionId: "directory", n, directoryVersion: n + 1 };
  reads.observe({
    type: "session.v2.notification",
    ...(visible
      ? {
          method: "session-v2/session/upserted",
          params: { ...common, session: row(sessionId, extra) },
        }
      : { method: "session-v2/session/removed", params: { ...common, hostId, sessionId } }),
  } as MobileServerEvent);
}

test("a temporarily delisted selection opens afresh on return without replaying input", async () => {
  const { reads, host, select, binds } = await fixture(true);
  try {
    await select();
    const scope = await reads.inputScope(sessionId);
    visibility(reads, false, 1);
    await settle();
    expect(reads.getSnapshot().selection?.phase).toBe("delisted");
    expect(reads.getSnapshot().selection?.session).toBeUndefined();
    expect(reads.isBound(sessionId)).toBe(false);
    host.park.add(dir + "open");
    visibility(reads, true, 2);
    visibility(reads, true, 3);
    await settle();
    expect(host.count(dir + "open")).toBe(2);
    expect(reads.getSnapshot().selection?.session).toBeUndefined();
    host.release();
    await settle();
    expect(reads.isBound(sessionId)).toBe(true);
    expect(binds).toEqual([sessionId, sessionId]);
    expect(() => reads.assertInputScope(scope)).toThrow();
    expect(host.count(dir + "submitInput")).toBe(0);
  } finally {
    reads.disconnect(true);
  }
});

test("a directory upsert cannot reopen a revoked or replaced selection", async () => {
  for (const action of ["revoke", "switch", "replace", "refuse"]) {
    const { reads, host, select, binds } = await fixture(true);
    try {
      await select();
      visibility(reads, false, 1);
      await settle();
      if (action === "revoke") reads.queueClient.revoke(sessionId);
      if (action === "switch") await select("other");
      if (action === "refuse")
        host.answers[dir + "open"] = () => fail(-32010, "Session access revoked");
      visibility(reads, true, 2, action === "replace" ? { createdAt: 99 } : {});
      await settle();
      visibility(reads, true, 3);
      await settle();
      expect(host.count(dir + "open")).toBe(action === "switch" || action === "refuse" ? 2 : 1);
      expect(binds).toEqual(action === "switch" ? [sessionId, "other"] : [sessionId]);
      if (action !== "switch") {
        expect(reads.getSnapshot().selection?.phase).toBe("denied");
        expect(reads.getSnapshot().selection?.session).toBeUndefined();
        expect(reads.isBound(sessionId)).toBe(false);
      }
    } finally {
      reads.disconnect(true);
    }
  }
});

test("an explicit full message read upgrades phone search without overwriting summary rows", async () => {
  const { reads, host, select } = await fixture(true);
  try {
    const preview = { ...answer, text: { text: "头", truncated: true, totalLength: 6 } };
    host.answers[dir + "open"] = () => ({
      result: opened(sessionId, [{ ...turn, items: [user, preview] }]),
    });
    const offsets: number[] = [];
    host.answers["session-v2/items/read"] = ({ range: { offset } }) => {
      offsets.push(offset);
      return {
        result: {
          data: [preview],
          missing: [],
          range: {
            status: "ok",
            field: "text",
            text: offset ? "尾" : "头",
            offset,
            totalLength: 6,
            end: !!offset,
          },
        },
      };
    };
    await select();
    const state = () => reads.getSnapshot().selection!.session!;
    const message = state().visibleItems[1]!;
    expect(offsets).toEqual([]);
    expect(await reads.readMessage(message)).toEqual({ status: "ok", text: "头尾" });
    expect(offsets).toEqual([0, 3]);
    expect(state().visibleItems[1]).toMatchObject({ text: { text: "头尾" } });
    expect(state().items[1]).toMatchObject({ text: { text: "头", truncated: true } });
    reads.deselect();
    await select();
    expect(state().visibleItems[1]).toMatchObject({ text: { text: "头", truncated: true } });
  } finally {
    reads.disconnect(true);
  }
});
