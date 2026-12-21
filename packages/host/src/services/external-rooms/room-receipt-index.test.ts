import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomManager } from "./room-manager.js";
import { scanLegacyInputs } from "./room-files.js";

test("startup imports old receipts asynchronously once and new receipts survive restart", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "room-receipt-index-"));
  const inputs: string[] = [];
  const open = () =>
    new RoomManager({
      rootDir: root,
      createAgent: () => {
        let running = false;
        return {
          start() {
            running = true;
          },
          isRunning() {
            return running;
          },
          stop() {
            running = false;
          },
          send(text) {
            inputs.push(text);
            return true;
          },
        };
      },
    });
  const first = open();
  const room = first.createRoom({ cwd: root });
  first.closeAll();
  const file = join(root, room.id, "messages.jsonl");
  fs.writeFileSync(
    file,
    Array.from(
      { length: 128 },
      (_, n) =>
        JSON.stringify({
          seq: n + 1,
          ts: 1,
          from: "system",
          type: "progress",
          text: "x".repeat(128 * 1024),
        }) + "\n",
    ).join(""),
  );
  const manager = open();
  const receipt = {
    clientMessageId: "intent",
    clientDeviceId: "phone",
    clientIntentHash: createHash("sha256").update("intent").digest("hex"),
  };
  const original = fs.readSync;
  let synchronousBytes = 0;
  const reader = spyOn(fs, "readSync").mockImplementation(((
    ...args: Parameters<typeof fs.readSync>
  ) => {
    const count = (original as any)(...args);
    if (fs.fstatSync(args[0]).size > 1024 * 1024) synchronousBytes += count;
    return count;
  }) as typeof fs.readSync);
  try {
    expect(() => manager.send(room.id, "hello", [], receipt)).toThrow("prepared");
    let yielded = false;
    setImmediate(() => {
      yielded = true;
    });
    const submitted = manager.sendTurn(room.id, "hello", [], receipt);
    expect(inputs).toHaveLength(0);
    expect(await submitted).toBe(true);
    expect(yielded).toBe(true);
    expect(manager.hasAcceptedInput(room.id, receipt)).toBe(true);
    expect(synchronousBytes).toBe(0);
    expect(manager.send(room.id, "hello", [], receipt)).toBe(true);
    synchronousBytes = 0;
    expect(manager.send(room.id, "hello", [], receipt)).toBe(true);
    expect(inputs).toHaveLength(1);
    // A cold replay never reads the old file synchronously.
    expect(synchronousBytes).toBeLessThan(16);
    manager.closeAll();
    // Neither a changed file nor a broken tail can change the completed import.
    fs.appendFileSync(file, "broken tail");
    const restarted = open();
    await restarted.prepareInputReceipts(room.id);
    expect(restarted.hasAcceptedInput(room.id, receipt)).toBe(true);
    expect(restarted.hasAcceptedInput(room.id, { ...receipt, clientDeviceId: "other" })).toBe(
      false,
    );
    restarted.closeAll();
  } finally {
    reader.mockRestore();
    manager.close(room.id);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("asynchronous receipt snapshots reject concurrent history mutation and malformed tails", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "room-receipt-proof-"));
  const file = join(root, "messages.jsonl");
  const raw = Array.from(
    { length: 16 },
    (_, n) => JSON.stringify({ seq: n + 1, text: "x".repeat(64 * 1024) }) + "\n",
  ).join("");
  try {
    fs.writeFileSync(file, raw);
    await expect(
      scanLegacyInputs(
        file,
        (value: any) => value,
        (message) => {
          if (message.seq === 1) fs.appendFileSync(file, JSON.stringify({ seq: 17 }) + "\n");
        },
      ),
    ).rejects.toThrow("changed");
    fs.writeFileSync(file, raw + '{"partial":');
    await expect(scanLegacyInputs(file, (value: any) => value)).rejects.toThrow("incomplete");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("imports only legacy user receipts, rolls back conflicts and retries after repair", async () => {
  const rootDir = fs.mkdtempSync(join(tmpdir(), "room-import-"));
  const id = "room_abc_def";
  const path = join(rootDir, id, "messages.jsonl");
  fs.mkdirSync(join(rootDir, id));
  fs.writeFileSync(
    join(rootDir, id, "room.json"),
    JSON.stringify({
      id,
      kind: "codex",
      cwd: rootDir,
      permissionMode: "default",
      createdAt: 1,
      lastActiveAt: 2,
      name: id,
    }),
  );
  const receipt = { clientDeviceId: "p", clientMessageId: "m", clientIntentHash: "a".repeat(64) };
  const row = (seq: number, hash: string) =>
    JSON.stringify({
      ...receipt,
      seq,
      from: "user",
      text: "not imported",
      clientIntentHash: hash,
    }) + "\n";
  const open = () =>
    new RoomManager({
      rootDir,
      createAgent() {
        throw Error("unexpected start");
      },
    });
  try {
    fs.writeFileSync(path, row(1, receipt.clientIntentHash) + row(2, "b".repeat(64)));
    const failed = open();
    await expect(failed.prepareInputReceipts(id)).rejects.toThrow("conflicting");
    failed.closeAll();
    const repaired = { ...receipt, clientIntentHash: "c".repeat(64) };
    fs.writeFileSync(path, row(1, repaired.clientIntentHash));
    const manager = open();
    await manager.prepareInputReceipts(id);
    expect(manager.hasAcceptedInput(id, repaired)).toBe(true);
    expect(() => manager.hasAcceptedInput(id, receipt)).toThrow();
    expect(fs.readFileSync(path, "utf8")).toBe(row(1, repaired.clientIntentHash));
    manager.closeAll();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
