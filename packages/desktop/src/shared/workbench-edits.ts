import { isWorkbenchRoomEdit, type WorkbenchRoomEdits } from "./workbench-rooms.js";
import { isCatalogEdit, type CatalogEdits, type StoredCatalogEdit } from "./catalog-edits.js";
import {
  isWorkbenchMemoryMethod,
  type MemoryOperations,
  type WorkbenchMemoryMethod,
} from "./memory-contracts.js";
import type { ApprovalLogEdits } from "./approval-log.js";
import { isWorkbenchPluginEdit, type WorkbenchPluginEdits } from "./workbench-plugin-edits.js";

export type WorkbenchEdits = WorkbenchRoomEdits &
  Pick<CatalogEdits, StoredCatalogEdit> &
  Pick<MemoryOperations, WorkbenchMemoryMethod> &
  ApprovalLogEdits &
  WorkbenchPluginEdits & {
    [K in "memory/previewProfilePromotion" | "memory/commitProfilePromotion"]: {
      input: MemoryOperations[K]["input"]["value"];
      result: MemoryOperations[K]["result"];
    };
  };
export type WorkbenchEdit = keyof WorkbenchEdits;
export function workbenchEditLabel(name: string): string | undefined {
  if (isWorkbenchRoomEdit(name)) return "Room operation";
  if (isCatalogEdit(name)) return "Catalog edit";
  if (
    isWorkbenchMemoryMethod(name) ||
    name === "memory/previewProfilePromotion" ||
    name === "memory/commitProfilePromotion"
  )
    return "Memory operation";
  if (name === "approvals/importLegacy") return "Approval history import";
  if (isWorkbenchPluginEdit(name)) return "Plugin operation";
  return undefined;
}
