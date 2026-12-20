import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { scanLegacyInputs } from "./room-files.js";
import type { RoomInputReceipt } from "./room-manager.js";

function receiptKey(room: string, receipt: RoomInputReceipt) {
  const { clientDeviceId, clientMessageId, clientIntentHash } = receipt;
  if (
    typeof clientDeviceId !== "string" ||
    !clientDeviceId ||
    clientDeviceId.length > 256 ||
    typeof clientMessageId !== "string" ||
    !clientMessageId ||
    clientMessageId.length > 200 ||
    clientDeviceId.includes("\0") ||
    clientMessageId.includes("\0") ||
    typeof clientIntentHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(clientIntentHash)
  )
    throw new Error("invalid room input receipt");
  return [room, clientDeviceId, clientMessageId];
}

/** The room owner is the sole writer. No session index rebuild can erase an accepted input. */
export class RoomInputStore {
  private readonly db: StorageDatabase;
  private readonly pending = new Map<string, Promise<void>>();
  private closed = false;

  constructor(root: string, rooms: readonly string[], legacyFile: (id: string) => string) {
    const file = join(root, "room-inputs.sqlite");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw Error("invalid room receipt database");
    const open = sqliteDriver();
    if (!open) throw Error("SQLite required for room receipts");
    this.db = open(file);
    this.db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS room_inputs(
        roomId TEXT NOT NULL, deviceId TEXT NOT NULL, clientMessageId TEXT NOT NULL,
        intentHash TEXT NOT NULL, PRIMARY KEY(roomId, deviceId, clientMessageId)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS room_input_imports(roomId TEXT PRIMARY KEY);
    `);
    // Limit open files and memory. A damaged room blocks only its own submissions.
    let previous = Promise.resolve();
    for (const room of rooms) {
      if (this.imported(room)) continue;
      const work = previous.then(async () => {
        if (this.closed) return;
        const path = legacyFile(room);
        const receipts: RoomInputReceipt[] = [];
        if (existsSync(path)) {
          await scanLegacyInputs(path, (value) => {
            const row = value as RoomInputReceipt & { seq: number; from: string };
            if (!row || !Number.isSafeInteger(row.seq)) return;
            if (
              row.clientMessageId !== undefined ||
              row.clientDeviceId !== undefined ||
              row.clientIntentHash !== undefined
            ) {
              if (row.from !== "user") throw Error("invalid room input author");
              receiptKey(room, row);
              const { clientDeviceId, clientMessageId, clientIntentHash } = row;
              receipts.push({ clientDeviceId, clientMessageId, clientIntentHash });
            }
            return { seq: row.seq };
          });
        }
        if (this.closed) return;
        this.db.transaction(() => {
          if (this.imported(room)) return;
          for (const receipt of receipts) this.accept(room, receipt);
          this.db.run("INSERT INTO room_input_imports VALUES (?)", [room]);
        });
        this.pending.delete(room);
      });
      this.pending.set(room, work);
      previous = work.catch(() => {});
    }
  }

  private imported(room: string) {
    return this.db.get("SELECT 1 FROM room_input_imports WHERE roomId=?", [room]);
  }

  importing(room: string) {
    return this.pending.has(room);
  }

  async ready(room: string) {
    await this.pending.get(room);
    if (this.closed) throw Error("room receipt database closed");
  }

  has(room: string, receipt: RoomInputReceipt) {
    if (this.pending.has(room)) throw Error("room input receipts must be prepared before send");
    const stored = this.lookup(room, receipt);
    if (stored && stored.intentHash !== receipt.clientIntentHash)
      throw Error("同一输入的内容已改变，请核对草稿后作为新消息发送。");
    return !!stored;
  }

  private lookup(room: string, receipt: RoomInputReceipt) {
    return this.db.get<{ intentHash: string }>(
      "SELECT intentHash FROM room_inputs WHERE roomId=? AND deviceId=? AND clientMessageId=?",
      receiptKey(room, receipt),
    );
  }

  accept(room: string, receipt: RoomInputReceipt) {
    const key = receiptKey(room, receipt);
    this.db.run("INSERT OR IGNORE INTO room_inputs VALUES (?, ?, ?, ?)", [
      ...key,
      receipt.clientIntentHash,
    ]);
    if (this.lookup(room, receipt)?.intentHash !== receipt.clientIntentHash)
      throw Error("conflicting room input receipts");
  }

  close() {
    if (!this.closed) this.db.close();
    this.closed = true;
  }
}
