import { AsyncLocalStorage } from "node:async_hooks";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { PetHostActionReceiptStore } from "../../main/pet/pet-host-action-receipts.js";
import { PetChatAttachmentContext } from "../../main/pet/pet-chat-attachment-context.js";
import { PetContextLinkStore } from "../../main/pet/pet-context-links.js";
import { PetReportReceiptStore } from "../../main/pet/pet-report-receipt-store.js";
import type { MimiTurnStorageCommand } from "../../shared/mimi-turn-storage.js";

/** Single storage-worker owner shared by chat, recovery and native Session reports. */
export function storedMimiTurns(dir: string) {
  const grants = new AsyncLocalStorage<Int32Array>();
  const replace = async (from: string, to: string) => {
    const permit = grants.getStore();
    if (!permit || Atomics.compareExchange(permit, 0, 0, 1) === -1)
      throw Error("Mimi turn write was withdrawn");
    renameSync(from, to);
  };
  const receipts = new PetHostActionReceiptStore(join(dir, "host-action-receipts.json"), replace);
  // Launch receipts must outlive the bounded rolling log of ordinary actions.
  // Share a file owner only while reads/writes overlap, then release it.
  const activeLedgers = new Map<string, { store: PetHostActionReceiptStore; users: number }>();
  async function usingLedger<T>(
    id: string,
    kind: string,
    operation: (store: PetHostActionReceiptStore) => Promise<T>,
  ): Promise<T> {
    const turn = /^(?:mimi-launch-v1):([a-f0-9]{64}):(?:[a-f0-9]{64})?$/u.exec(id);
    if (!turn || !(kind.startsWith("launch:") || kind.startsWith("control:")))
      return operation(receipts);
    const key = turn[1]!;
    let entry = activeLedgers.get(key);
    if (!entry) {
      entry = {
        store: new PetHostActionReceiptStore(
          join(dir, "delegation-receipts", key + ".json"),
          replace,
        ),
        users: 0,
      };
      activeLedgers.set(key, entry);
    }
    entry.users++;
    try {
      return await operation(entry.store);
    } finally {
      if (--entry.users === 0) activeLedgers.delete(key);
    }
  }
  const attachments = new PetChatAttachmentContext(dir, replace);
  const contexts = new PetContextLinkStore(join(dir, "context-links.json"), replace);
  const reports = new PetReportReceiptStore(join(dir, "report-receipts.json"), Date.now, replace);
  return async ({ cmd, permit }: { cmd: MimiTurnStorageCommand; permit: Int32Array }) =>
    grants.run(permit, async () => {
      switch (cmd.action) {
        case "prepareDelegation":
          return usingLedger(cmd.args[1], cmd.args[2], (ledger) => ledger.prepareDelegation(...cmd.args));
        case "delegationReceipts":
          return usingLedger(cmd.args[1], "launch:", (ledger) =>
            ledger.delegationReceipts(...cmd.args),
          );
        case "loadReceipts":
          return receipts.load();
        case "findReceipt":
          return receipts.find(...cmd.args);
        case "claim":
          return usingLedger(cmd.args[1], cmd.args[3], (ledger) => ledger.claim(...cmd.args));
        case "complete":
          return usingLedger(cmd.args[1], cmd.args[3].kind, (ledger) => ledger.record(...cmd.args));
        case "rememberAttachments":
          return attachments.remember(...cmd.args);
        case "attachments":
          return attachments.list(...cmd.args);
        case "clearAttachments":
          return attachments.clear(...cmd.args);
        case "linkContext":
          return contexts.record(...cmd.args);
        case "linkedContexts":
          return contexts.query(...cmd.args);
        case "delivered":
          return reports.has(...cmd.args);
        case "markDelivered":
          return reports.mark(...cmd.args);
        default:
          throw Error("Unknown Mimi turn storage operation");
      }
    });
}
