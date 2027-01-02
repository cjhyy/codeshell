import { expect, test } from "bun:test";
import type {
  SessionDirectoryEntry,
  SessionV3Method,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, type Receiver, type SessionTransport } from "./index.js";

/**
 * A reply that never came does not mean the Host did nothing. Whatever goes
 * wrong, a client sends each change once; afterwards it only reads.
 */
const address = { hostId: "h", sessionId: "s" };
const key = { ...address, projectId: "p", inputId: "in", operationId: "op" };
const row: SessionDirectoryEntry = {
  ...address,
  projectId: "p",
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title: "first",
  titleSource: "custom",
  createdAt: 0,
  lastActivityAt: 1,
  runState: "idle",
  settings: {},
  effective: {},
  pendingQuestions: 0,
  pendingApprovals: 0,
  link: "occupied",
};
const writes = [
  "submitInput",
  "queue",
  "control",
  "updateSettings",
  "updateMeta",
  "resolveWriter",
  "openQuickChat",
  "closeQuickChat",
  "stop",
];

class Wire implements SessionTransport {
  calls: string[] = [];
  receiver?: Receiver;
  constructor(private readonly fail?: (method: string) => Promise<never> | undefined) {}
  clock = {
    // Short waits are retries and run at once; polling never comes round.
    schedule: (ms: number, run: () => void) => {
      if (ms < 1500) queueMicrotask(run);
      return () => {};
    },
  };
  listen(receiver: Receiver) {
    this.receiver = receiver;
    return () => {};
  }
  async request<M extends SessionV3Method>(name: M, params: any): Promise<SessionV3Result<M>> {
    const method = name.split("/").pop()!;
    this.calls.push(method);
    const failed = writes.includes(method) && this.fail?.(method);
    if (failed) return failed;
    const answers: Record<string, () => unknown> = {
      initialize: () => ({
        hostId: "h",
        sessionVersion: 3,
        capabilities: {
          methods: [
            "sessions/open",
            "sessions/changes",
            "sessions/list",
            "sessions/updateSettings",
            "sessions/updateMeta",
            "items/list",
          ].map((method) => "session-v2/" + method),
          push: true,
          maxTurnsPage: 100,
          maxItemsPage: 200,
          ordinaryInput: true,
          inputReceipts: true,
        },
      }),
      open: () => ({
        session: row,
        incarnation: "inc",
        watermark: 1,
        pending: { questions: [], approvals: [] },
        turns: [],
      }),
      list: () => ({ hostId: "h", projectId: "p", directoryVersion: 1, sessions: [row] }),
      changes: () => ({
        reset: false,
        turns: [],
        items: [],
        removed: [],
        next: params.since,
        more: false,
      }),
      getInputReceipt: () => ({ ...key, status: "missing" }),
      inputCapabilities: () => ({ hostId: "h", drafts: true, goals: true, quickChat: true }),
    };
    const answer = answers[method];
    if (!answer) throw Object.assign(Error(method), { code: -32601 });
    return answer() as SessionV3Result<M>;
  }
  sent() {
    return this.calls.filter((method) => writes.includes(method));
  }
}

const changes: [string, (c: SessionClient) => Promise<unknown>][] = [
  ["submitInput", (c) => c.submitInput({ ...key, channel: "native", input: { text: "hello" } })],
  [
    "queue",
    (c) => c.queue("s", { kind: "cancel", queueItemId: "q", expectedRevision: 1 } as never),
  ],
  ["control", (c) => c.control("s", { kind: "stop", expectedRunId: "run" })],
  ["control", (c) => c.control("s", { kind: "append", expectedRunId: "run" } as never)],
  [
    "updateSettings",
    (c) => c.updateSettings({ ...address, operationId: "op", patch: { model: "m" } } as never),
  ],
  [
    "updateMeta",
    (c) => c.updateMeta({ ...address, operationId: "op", patch: { title: "t" } } as never),
  ],
  ["resolveWriter", (c) => c.resolveWriter(row, "retry")],
  ["openQuickChat", (c) => c.openQuickChat({ projectId: "p", sessionId: "s" })],
];
const failures: [string, () => Promise<never>][] = [
  ["the reply is lost", () => Promise.reject(Error("connection closed"))],
  ["the Host is busy", () => Promise.reject(Object.assign(Error("busy"), { code: -32012 }))],
  [
    "the Host does not know it",
    () => Promise.reject(Object.assign(Error("unknown method"), { code: -32601 })),
  ],
  ["no reply comes before the connection is replaced", () => new Promise<never>(() => {})],
];

for (const [failure, fail] of failures)
  for (const [index, [method, change]] of changes.entries())
    test(`${method} #${index} is sent once when ${failure}`, async () => {
      const first = new Wire(() => fail());
      const client = new SessionClient({ clock: first.clock, profile: "desktop" });
      await client.connect(first, "device");
      await client.directory(["p"]);
      await client.open("s");
      const settled = change(client).then(
        () => "answered",
        () => "failed",
      );
      await Bun.sleep(5);
      expect(first.sent()).toEqual([method]);
      // A new connection reads again; it never repeats the change.
      const second = new Wire();
      await client.connect(second, "device");
      await client.open("s");
      await Bun.sleep(5);
      expect(first.sent()).toEqual([method]);
      expect(second.sent()).toEqual([]);
      if (!failure.startsWith("no reply")) expect(await settled).toBe("failed");
    });
