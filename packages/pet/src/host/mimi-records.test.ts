import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StoredMimiRecords } from "./mimi-records.js";
import type { MimiRecordCall } from "./mimi-records-contract.js";

test("Mimi records reject withdrawn writes at the file replacement and keep concurrent updates across reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "host-mimi-records-"));
  const permit = () => new Int32Array(new SharedArrayBuffer(4));
  try {
    const owner = new StoredMimiRecords(dir);
    const run = (call: MimiRecordCall, p = permit()) => owner.run({ call, permit: p });
    const lost = permit();
    Atomics.store(lost, 0, -1);
    await expect(run({ action: "remember", args: ["revoked", "user"] }, lost)).rejects.toThrow(
      "revoked",
    );
    await expect(readFile(join(dir, "memories.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await Promise.all(["a", "b"].map((text) => run({ action: "remember", args: [text, "user"] })));
    const cold = new StoredMimiRecords(dir);
    expect(
      (await cold.run({ call: { action: "memoryList", args: [] }, permit: permit() })).result,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: "a" }),
        expect.objectContaining({ text: "b" }),
      ]),
    );
    const entry = {
      segmentId: "seg-a",
      title: "Journal",
      summary: "synthetic",
      startedAt: 2,
      endedAt: 5,
      messageCount: 1,
      range: { start: 0, end: 1 },
    };
    await expect(run({ action: "record", args: [entry] }, lost)).rejects.toThrow("revoked");
    await expect(readFile(join(dir, "journal.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memoryRecall shares one hot directory but reads live data and never persists its snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mimi-record-index-"));
  try {
    const owner = new StoredMimiRecords(dir);
    const run = async (call: MimiRecordCall, store = owner) =>
      (await store.run({ call, permit: new Int32Array(new SharedArrayBuffer(4)) })).result;
    const read = (store = owner) =>
      run(
        {
          action: "memoryRecall",
          args: [{ message: "你好", memoryMode: "index", memoryIndexScope: "same-session" }],
        },
        store,
      );
    await run({ action: "remember", args: ["用简体中文", "user"] });
    const first = await read();
    await run({ action: "remember", args: ["项目文档用蓝纸", "auto"] });
    expect(await read()).toEqual(first);
    await run({ action: "remember", args: ["称呼我为阿梨", "mimi"] });
    expect(await read()).toEqual({
      memoryIndex: { total: 1, entries: ["用简体中文"] },
      matchedMemories: ["称呼我为阿梨"],
    });
    expect(await read(new StoredMimiRecords(dir))).toEqual({
      memoryIndex: { total: 3, entries: ["用简体中文", "称呼我为阿梨", "项目文档用蓝纸"] },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("work inbox claims commit once, survive a reopen, and withdraw before replacing the file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mimi-inbox-claims-"));
  try {
    const owner = new StoredMimiRecords(dir);
    const permit = () => new Int32Array(new SharedArrayBuffer(4));
    const claim = { action: "inboxClaim", args: ["completed:fixture"] } as const;
    const call = (): MimiRecordCall => ({ action: claim.action, args: [claim.args[0]] });
    const withdrawn = permit();
    Atomics.store(withdrawn, 0, -1);
    await expect(owner.run({ call: call(), permit: withdrawn })).rejects.toThrow("revoked");
    const outcomes = await Promise.all(
      [1, 2].map(() => owner.run({ call: call(), permit: permit() })),
    );
    expect(outcomes.map((a) => (a.result as { added: boolean }).added).sort()).toEqual([
      false,
      true,
    ]);
    const reopened = new StoredMimiRecords(dir);
    expect(
      (await reopened.run({ call: { action: "inboxSnapshot", args: [] }, permit: permit() }))
        .result,
    ).toEqual({ revision: 1, dismissedIds: ["completed:fixture"] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
