import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { storedAttentionReceipts } from "./mimi-attention-receipts.js";
import type { MimiRouteCall } from "./mimi-conversation-routes-contract.js";
import { StoredMimiConversationRoutes } from "./mimi-conversation-routes.js";
import type { NoticeLedgerCall } from "./mimi-notice-ledger-contract.js";
import { StoredMimiNoticeLedger } from "./mimi-notice-ledger.js";
import { storedMimiProactiveState } from "./mimi-proactive-state.js";
import type { MimiProactiveCommand } from "./mimi-proactive-state-contract.js";
import type { MimiRecordCall } from "./mimi-records-contract.js";
import { StoredMimiRecords } from "./mimi-records.js";
import type { MimiRuleCall } from "./mimi-rules-contract.js";
import { StoredMimiRules } from "./mimi-rules.js";
import type { MimiTurnStorageCommand } from "./mimi-turn-storage-contract.js";
import { storedMimiTurns } from "./mimi-turn-storage.js";
import { StoredMimiWorkMemory } from "./mimi-work-memory.js";
import { PetLongTaskStore } from "./pet-long-task-store.js";
import type { NoticeRule } from "./pet-rule-store.js";
import { createPetSummaryStore } from "./pet-summary-store.js";

type Mark = 1 | 2;
interface Opened {
  has(mark: Mark): Promise<boolean>;
  add(mark: Mark): Promise<unknown>;
}
interface Subject {
  file: string;
  /** What happens to a file whose content cannot be used, once its bytes are kept beside it. */
  damaged: "refuses" | "starts over";
  open(dir: string): Opened;
  /** Where the file keeps its rows; absent when it holds none that are kept one by one. */
  rows?: string | null;
  versioned?: false;
}

const permit = () => new Int32Array(new SharedArrayBuffer(4));
const ok = <T>(reply: { ok: true; value: T } | { ok: false; code: string }): T => {
  if (!reply.ok) throw Error(reply.code);
  return reply.value;
};

const records = (open: (run: (call: MimiRecordCall) => Promise<unknown>) => Opened) => {
  return (dir: string) => {
    const owner = new StoredMimiRecords(dir);
    return open(async (call) => (await owner.run({ call, permit: permit() })).result);
  };
};
const turns = (open: (run: (cmd: MimiTurnStorageCommand) => Promise<unknown>) => Opened) => {
  return (dir: string) => {
    const owner = storedMimiTurns(dir);
    return open((cmd) => owner({ cmd, permit: permit() }));
  };
};

const reportId = (mark: Mark) => String(mark).repeat(32);
const subjects: Subject[] = [
  {
    file: "rules.json",
    damaged: "refuses",
    rows: "rules",
    open(dir) {
      const owner = new StoredMimiRules(dir);
      const run = async (call: MimiRuleCall) => ok(await owner.run({ call, permit: permit() }));
      return {
        has: async (mark) =>
          ((await run({ method: "list", args: [] })) as NoticeRule[]).some(
            (rule) => rule.when.kind === "session" && rule.when.sessionId === `session-${mark}`,
          ),
        add: (mark) =>
          run({
            method: "upsertSessionRule",
            args: [
              {
                sessionId: `session-${mark}`,
                createdBy: "bell",
                events: ["done"],
                scope: "turn",
                channel: "auto",
                attention: "always",
                target: { kind: "owner" },
                origin: "user",
                armedAt: 1,
              },
            ],
          }),
      };
    },
  },
  {
    file: "notices.json",
    damaged: "starts over",
    rows: "records",
    open(dir) {
      const owner = new StoredMimiNoticeLedger(dir);
      const run = async (call: NoticeLedgerCall) => ok(await owner.run({ call, permit: permit() }));
      return {
        has: async (mark) =>
          (await run({ method: "hasSeen", args: [`notice:${mark}`] })) as boolean,
        add: (mark) =>
          run({
            method: "record",
            args: [
              {
                kind: "session.done",
                priority: "P1",
                dedupeKey: `notice:${mark}`,
                sessionId: "fixture",
                ruleIds: [],
                facts: { title: "Fixture" },
                decision: { outlet: "desktop", reason: "present-desktop" },
              },
            ],
          }),
      };
    },
  },
  {
    file: "conversation-session-routes.json",
    damaged: "starts over",
    rows: "routes",
    open(dir) {
      const owner = new StoredMimiConversationRoutes(dir);
      const run = async (call: MimiRouteCall) =>
        (await owner.run({ call, permit: permit() })).value;
      return {
        has: async (mark) =>
          ((await run({ method: "all", args: [] })) as { sessionId: string }[]).some(
            (route) => route.sessionId === `session-${mark}`,
          ),
        add: (mark) =>
          run({
            method: "upsert",
            args: [
              {
                routeKey: `im:fixture\0chat-${mark}\0sender`,
                channel: "fixture",
                target: `chat-${mark}`,
                senderId: "sender",
                sessionId: `session-${mark}`,
                sessionTitle: "Fixture",
                mode: "bound",
                origin: "enter",
              },
            ],
          }),
      };
    },
  },
  {
    file: "proactive.json",
    damaged: "starts over",
    rows: null,
    open(dir) {
      const owner = storedMimiProactiveState(dir);
      const run = (call: MimiProactiveCommand) => owner({ call, permit: permit() });
      const kind = (mark: Mark) => (mark === 1 ? "morning" : "evening");
      return {
        has: async (mark) => {
          const reply = await run({ type: "read" });
          return "state" in reply && reply.state?.briefs[kind(mark)] !== undefined;
        },
        add: (mark) => run({ type: "markBrief", kind: kind(mark), at: 1_000, day: 1 }),
      };
    },
  },
  {
    file: "attention-receipts.json",
    damaged: "starts over",
    versioned: false,
    rows: "",
    open(dir) {
      const write = storedAttentionReceipts(dir);
      const rows = (mark: Mark) => [{ key: `attention:${mark}`, state: "dismissed" as const }];
      return {
        // A claim answers with the keys nobody had recorded.
        has: async (mark) =>
          (await write({ call: { type: "claim", rows: rows(mark) }, permit: permit() })).length ===
          0,
        add: async (mark) => write({ call: { type: "mark", rows: rows(mark) }, permit: permit() }),
      };
    },
  },
  {
    file: "report-receipts.json",
    damaged: "starts over",
    versioned: false,
    rows: "",
    open: turns((run) => ({
      has: (mark) => run({ action: "delivered", args: [reportId(mark)] }) as Promise<boolean>,
      add: (mark) => run({ action: "markDelivered", args: [reportId(mark)] }),
    })),
  },
  {
    file: "chat-attachment-context.json",
    damaged: "starts over",
    rows: null,
    open: turns((run) => {
      const at = Date.now();
      const scope = (mark: Mark) => ({ routeKey: `route-${mark}`, sessionId: "mimi" });
      return {
        has: async (mark) =>
          ((await run({ action: "attachments", args: [scope(mark)] })) as unknown[]).length > 0,
        add: (mark) =>
          run({
            action: "rememberAttachments",
            args: [
              {
                ...scope(mark),
                attachments: [
                  {
                    id: `image-${mark}`,
                    sessionId: "mimi",
                    kind: "image",
                    origin: "im-gateway",
                    path: "attachments/fixture.png",
                    relPath: "attachments/fixture.png",
                    absPath: join(tmpdir(), "fixture-not-read.png"),
                    mime: "image/png",
                    size: 100,
                    sha256: "a".repeat(64),
                    createdAt: at,
                  },
                ],
              },
            ],
          }),
      };
    }),
  },
  {
    file: "context-links.json",
    damaged: "refuses",
    rows: null,
    open: turns((run) => ({
      has: async (mark) =>
        (
          (await run({
            action: "linkedContexts",
            args: [{ clientMessageId: `message-${mark}` }],
          })) as { totalCount: number }
        ).totalCount > 0,
      add: (mark) =>
        run({
          action: "linkContext",
          args: [
            {
              clientMessageId: `message-${mark}`,
              originRef: { id: "origin-desktop", kind: "desktop", channel: "mimi" },
              eventKind: "chat",
              at: mark,
              tasks: [],
            },
          ],
        }),
    })),
  },
  {
    file: "host-action-receipts.json",
    damaged: "refuses",
    rows: null,
    open: turns((run) => ({
      has: async (mark) =>
        (await run({ action: "findReceipt", args: ["mimi", `request-${mark}`, 0] })) !== undefined,
      add: (mark) =>
        run({ action: "claim", args: ["mimi", `request-${mark}`, 0, "outboundMessage"] }),
    })),
  },
  {
    file: "work-inbox.json",
    damaged: "refuses",
    rows: "dismissedIds",
    open: records((run) => ({
      has: async (mark) =>
        (
          (await run({ action: "inboxSnapshot", args: [] })) as { dismissedIds: string[] }
        ).dismissedIds.includes(`completed:item-${mark}`),
      add: (mark) => run({ action: "inboxAdd", args: [[`completed:item-${mark}`]] }),
    })),
  },
  {
    file: "memories.json",
    damaged: "refuses",
    rows: "entries",
    open: records((run) => ({
      has: async (mark) =>
        ((await run({ action: "memoryList", args: [] })) as { text: string }[]).some(
          (entry) => entry.text === `fixture memory ${mark}`,
        ),
      add: (mark) => run({ action: "remember", args: [`fixture memory ${mark}`, "user"] }),
    })),
  },
  {
    file: "journal.json",
    damaged: "refuses",
    rows: "entries",
    open: records((run) => ({
      has: async (mark) =>
        ((await run({ action: "journalIds", args: [] })) as string[]).includes(`segment-${mark}`),
      add: (mark) =>
        run({
          action: "record",
          args: [
            {
              segmentId: `segment-${mark}`,
              title: "Fixture",
              summary: "Fixture",
              startedAt: 1,
              endedAt: 1 + mark,
              messageCount: 1,
              range: { start: 0, end: 1 },
            },
          ],
        }),
    })),
  },
  {
    file: "work-memory.json",
    damaged: "refuses",
    rows: "entries",
    open(dir) {
      const owner = new StoredMimiWorkMemory(dir);
      return {
        has: async (mark) =>
          (await owner.run({ type: "snapshot" })).segments.some(
            (segment) => segment.boundaryBeforeMessageId === `message-${mark}`,
          ),
        add: async (mark) => {
          await owner.run({ type: "clear", sessionId: "mimi" });
          await owner.run({
            type: "begin",
            sessionId: "mimi",
            clientMessageId: `message-${mark}`,
          });
        },
      };
    },
  },
  {
    file: "summaries.json",
    damaged: "starts over",
    rows: "entries",
    open(dir) {
      const store = createPetSummaryStore(join(dir, "summaries.json"));
      return {
        has: async (mark) => {
          await store.load();
          return store.get(`session-${mark}`) !== undefined;
        },
        add: async (mark) => {
          await store.load();
          store.set(`session-${mark}`, 1, "Fixture");
          await store.flush();
        },
      };
    },
  },
  {
    file: "long-tasks.json",
    damaged: "refuses",
    rows: "tasks",
    open(dir) {
      const store = new PetLongTaskStore(join(dir, "long-tasks.json"));
      return {
        has: async (mark) => {
          await store.load();
          return store.getSnapshot().tasks.some((task) => task.objective === `fixture ${mark}`);
        },
        add: async (mark) => {
          await store.load();
          return store.create({
            id: `task-${mark}`,
            originClientMessageId: `origin-${mark}`,
            objective: `fixture ${mark}`,
            workspacePath: null,
            sessionId: `session-${mark}`,
            at: mark,
          });
        },
      };
    },
  },
];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

/** A directory whose one store already holds mark 1. */
async function seeded(subject: Subject) {
  const dir = mkdtempSync(join(tmpdir(), "mimi-unreadable-"));
  roots.push(dir);
  await subject.open(dir).add(1);
  const file = join(dir, subject.file);
  return { dir, file, bytes: readFileSync(file) };
}

/** Everything else in the store's directory that was made from this file. */
const beside = (file: string) =>
  readdirSync(dirname(file)).filter(
    (name) => name !== basename(file) && name.startsWith(`${basename(file)}.`),
  );

/** Root ignores permission bits, and Windows has none. */
const noModes = process.platform === "win32" || process.getuid?.() === 0;

for (const subject of subjects) {
  describe(subject.file, () => {
    test.skipIf(noModes)("keeps its content while the file cannot be opened", async () => {
      const { dir, file, bytes } = await seeded(subject);
      const store = subject.open(dir);
      chmodSync(file, 0o000);
      try {
        await expect(store.has(1)).rejects.toThrow("EACCES");
        await expect(store.add(2)).rejects.toThrow("EACCES");
      } finally {
        chmodSync(file, 0o600);
      }
      expect(readFileSync(file).equals(bytes)).toBe(true);
      expect(beside(file)).toEqual([]);

      expect(await store.has(1)).toBe(true);
      await store.add(2);
      const reopened = subject.open(dir);
      expect([await reopened.has(1), await reopened.has(2)]).toEqual([true, true]);
    });

    test("keeps the exact bytes of a truncated file", async () => {
      const { dir, file, bytes } = await seeded(subject);
      const truncated = bytes.subarray(0, Math.floor(bytes.length / 2));
      writeFileSync(file, truncated);
      const store = subject.open(dir);
      if (subject.damaged === "refuses") {
        await expect(store.has(1)).rejects.toMatchObject({ name: "DamagedFileError" });
        await expect(store.add(2)).rejects.toMatchObject({ name: "DamagedFileError" });
        expect(readFileSync(file).equals(truncated)).toBe(true);
      } else {
        expect(await store.has(1)).toBe(false);
        await store.add(2);
        expect(await subject.open(dir).has(2)).toBe(true);
      }
      const copies = beside(file);
      expect(copies).toHaveLength(1);
      expect(readFileSync(join(dir, copies[0]!)).equals(truncated)).toBe(true);

      if (subject.damaged === "refuses") {
        writeFileSync(file, bytes);
        expect(await store.has(1)).toBe(true);
        await store.add(2);
        const reopened = subject.open(dir);
        expect([await reopened.has(1), await reopened.has(2)]).toEqual([true, true]);
      }
    });

    test("does not take content of another shape for an empty store", async () => {
      const { dir, file } = await seeded(subject);
      const foreign = JSON.stringify({ version: subject.versioned === false ? 1 : "1" });
      writeFileSync(file, foreign);
      const store = subject.open(dir);
      if (subject.damaged === "refuses") {
        await expect(store.add(2)).rejects.toMatchObject({ name: "DamagedFileError" });
        expect(readFileSync(file, "utf8")).toBe(foreign);
      } else await store.add(2);
      const copies = beside(file);
      expect(copies).toHaveLength(1);
      expect(readFileSync(join(dir, copies[0]!), "utf8")).toBe(foreign);
    });

    test.skipIf(noModes)("reports a write the disk refused and keeps the old content", async () => {
      const { dir, file, bytes } = await seeded(subject);
      const store = subject.open(dir);
      expect(await store.has(1)).toBe(true);
      chmodSync(dir, 0o500);
      try {
        await expect(store.add(2)).rejects.toThrow("EACCES");
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(readFileSync(file).equals(bytes)).toBe(true);
      await store.add(2);
      const reopened = subject.open(dir);
      expect([await reopened.has(1), await reopened.has(2)]).toEqual([true, true]);
    });

    if (subject.versioned !== false)
      test("leaves a newer build's file alone", async () => {
        const { dir, file, bytes } = await seeded(subject);
        const newer = JSON.stringify({ ...JSON.parse(bytes.toString("utf8")), version: 99 });
        writeFileSync(file, newer);
        const store = subject.open(dir);
        await expect(store.has(1)).rejects.toThrow();
        await expect(store.add(2)).rejects.toThrow();
        expect(readFileSync(file, "utf8")).toBe(newer);
        expect(beside(file)).toEqual([]);
      });

    if (typeof subject.rows === "string")
      test("writes a row it does not understand back as it was", async () => {
        const { dir, file, bytes } = await seeded(subject);
        const unknown = { kind: "from-another-build", detail: { nested: ["kept"] } };
        const content = JSON.parse(bytes.toString("utf8"));
        const rows = subject.rows ? content[subject.rows] : content;
        rows.unshift(unknown);
        writeFileSync(file, JSON.stringify(content));
        const store = subject.open(dir);
        expect(await store.has(1)).toBe(true);
        await store.add(2);
        expect(await subject.open(dir).has(2)).toBe(true);
        expect(JSON.stringify(JSON.parse(readFileSync(file, "utf8")))).toContain(
          JSON.stringify(unknown),
        );
      });
  });
}

describe("metadata.json", () => {
  const read = async (owner: StoredMimiRecords) =>
    (
      (await owner.run({ call: { action: "metadata", args: [] }, permit: permit() })).result as {
        petSessionId: string;
      }
    ).petSessionId;
  async function seededMetadata() {
    const dir = mkdtempSync(join(tmpdir(), "mimi-unreadable-"));
    roots.push(dir);
    const id = await read(new StoredMimiRecords(dir));
    const file = join(dir, "metadata.json");
    return { dir, id, file, bytes: readFileSync(file) };
  }

  test.skipIf(noModes)("keeps Mimi's Session while the file cannot be opened", async () => {
    const { dir, id, file, bytes } = await seededMetadata();
    const owner = new StoredMimiRecords(dir);
    chmodSync(file, 0o000);
    try {
      await expect(read(owner)).rejects.toThrow("EACCES");
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(await read(owner)).toBe(id);
    expect(beside(file)).toEqual([]);
  });

  for (const [name, damage] of [
    ["truncated", (bytes: Buffer) => bytes.subarray(0, 10)],
    ["without a Session id", () => Buffer.from(JSON.stringify({ version: 1 }))],
  ] as const)
    test(`does not start another Session when the file is ${name}`, async () => {
      const { dir, id, file, bytes } = await seededMetadata();
      const content = damage(bytes);
      writeFileSync(file, content);
      const owner = new StoredMimiRecords(dir);
      await expect(read(owner)).rejects.toMatchObject({ name: "DamagedFileError" });
      expect(readFileSync(file).equals(content)).toBe(true);
      expect(beside(file)).toHaveLength(1);
      writeFileSync(file, bytes);
      expect(await read(owner)).toBe(id);
    });

  test("leaves a newer build's file alone", async () => {
    const { dir, file, bytes } = await seededMetadata();
    const newer = JSON.stringify({ ...JSON.parse(bytes.toString("utf8")), version: 99 });
    writeFileSync(file, newer);
    await expect(read(new StoredMimiRecords(dir))).rejects.toThrow("newer version");
    expect(readFileSync(file, "utf8")).toBe(newer);
    expect(beside(file)).toEqual([]);
  });

  test.skipIf(noModes)(
    "creates nothing in a directory that cannot be written, then does",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "mimi-unreadable-"));
      roots.push(dir);
      const petDir = join(dir, "pet");
      mkdirSync(petDir, { mode: 0o500 });
      const owner = new StoredMimiRecords(petDir);
      await expect(read(owner)).rejects.toThrow("EACCES");
      chmodSync(petDir, 0o700);
      expect(await read(owner)).toBe(await read(new StoredMimiRecords(petDir)));
    },
  );
});
