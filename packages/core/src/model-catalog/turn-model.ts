import type { TurnModel } from "../types.js";
import { getMergedCatalog } from "./index.js";

/** `-20261001` or `-2026-10-01`: a dated build of the model named before it. */
const BUILD_DATE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * How a model is recorded beside the answer it gave: the id that answered, the
 * catalog's name for it when there is one, and the effort it was asked for.
 */
export function turnModel(id: string, effort?: string): TurnModel {
  const names = new Map<string, string>();
  for (const entry of getMergedCatalog())
    if (entry.tag === "text")
      for (const { value, label } of entry.modelPresets ?? [])
        if (label && !names.has(value)) names.set(value, label);
  const name = names.get(id) ?? names.get(id.replace(BUILD_DATE, ""));
  return { id, ...(name ? { name } : {}), ...(effort ? { effort } : {}) };
}
