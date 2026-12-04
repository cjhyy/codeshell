import { isCatalogEdit, type CatalogEdits, type StoredCatalogEdit } from "./catalog-edits.js";
import {
  isWorkbenchMemoryMethod,
  type MemoryOperations,
  type WorkbenchMemoryMethod,
} from "./memory-contracts.js";

export type WorkbenchEdits = Pick<CatalogEdits, StoredCatalogEdit> &
  Pick<MemoryOperations, WorkbenchMemoryMethod>;
export type WorkbenchEdit = keyof WorkbenchEdits;
export function workbenchEditLabel(name: string): string | undefined {
  if (isCatalogEdit(name)) return "Catalog edit";
  if (isWorkbenchMemoryMethod(name)) return "Memory operation";
  return undefined;
}
