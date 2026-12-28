/**
 * upsertCatalogEntry — add-or-update a CatalogEntry in the user catalog array,
 * keyed by `id`. Pure: returns a new array, input untouched. Existing id →
 * replaced in place (order preserved); new id → appended. The catalog edit tool
 * wraps this with backup + zod validate + atomic write.
 */
import type { CatalogEntry, ModelPreset } from "./types.js";

/** `row` comes from the user's file and may be anything. */
export function hasCatalogId(row: unknown, id: string): boolean {
  return (row as { id?: unknown } | null)?.id === id;
}

export function upsertCatalogEntry<Row>(
  existing: readonly Row[],
  entry: CatalogEntry & Row,
): Row[] {
  const idx = existing.findIndex((row) => hasCatalogId(row, entry.id));
  if (idx === -1) return [...existing, entry];
  const next = existing.slice();
  next[idx] = entry;
  return next;
}

/** Add or replace one model preset by its provider-scoped model id. */
export function upsertModelPreset(existing: ModelPreset[], preset: ModelPreset): ModelPreset[] {
  const idx = existing.findIndex((candidate) => candidate.value === preset.value);
  if (idx === -1) return [...existing, preset];
  const next = existing.slice();
  next[idx] = preset;
  return next;
}

/** The editor and its under-lock snapshot check must see the same presets. */
export function overlayCatalogEntry(
  base: CatalogEntry | undefined,
  userEntry: CatalogEntry,
): CatalogEntry {
  if (!base || userEntry.modelPresetsMode !== "merge") return userEntry;
  const presets = new Map((base.modelPresets ?? []).map((preset) => [preset.value, preset]));
  for (const preset of userEntry.modelPresets ?? []) presets.set(preset.value, preset);
  return {
    ...base,
    ...userEntry,
    modelPresets: [...presets.values()],
  };
}
