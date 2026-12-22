import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RuntimeDiscoveredModel } from "@cjhyy/code-shell-capability-coding/external-runtimes";

const MAX_BYTES = 256 * 1024;

/** The last model list each runtime reported: shown until a new discovery answers. */
export interface RuntimeModelSnapshots {
  read(runtimeId: string): readonly RuntimeDiscoveredModel[] | undefined;
  write(runtimeId: string, models: readonly RuntimeDiscoveredModel[]): void;
}

function isModel(value: unknown): value is RuntimeDiscoveredModel {
  const row = value as Partial<RuntimeDiscoveredModel> | null;
  return (
    typeof row?.model === "string" &&
    row.model.length > 0 &&
    typeof row.displayName === "string" &&
    typeof row.isDefault === "boolean" &&
    (row.supportsImages === undefined || typeof row.supportsImages === "boolean")
  );
}

function load(path: string): Map<string, readonly RuntimeDiscoveredModel[]> {
  try {
    if (statSync(path).size > MAX_BYTES) return new Map();
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return new Map();
    return new Map(
      Object.entries(parsed).filter(
        (entry): entry is [string, RuntimeDiscoveredModel[]] =>
          Array.isArray(entry[1]) && entry[1].every(isModel),
      ),
    );
  } catch {
    // A missing or damaged cache only means there is no earlier list to show.
    return new Map();
  }
}

/** Presentation cache only. It never admits a runtime, and losing it is harmless. */
export function fileRuntimeModelSnapshots(path: string): RuntimeModelSnapshots {
  let snapshots: Map<string, readonly RuntimeDiscoveredModel[]> | undefined;
  const current = () => (snapshots ??= load(path));
  return {
    read: (runtimeId) => current().get(runtimeId),
    write(runtimeId, models) {
      if (JSON.stringify(current().get(runtimeId)) === JSON.stringify(models)) return;
      current().set(runtimeId, models);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(temporary, JSON.stringify(Object.fromEntries(current())), { mode: 0o600 });
        renameSync(temporary, path);
      } catch {
        try {
          rmSync(temporary, { force: true });
        } catch {
          // The directory itself may be unusable.
        }
      }
    },
  };
}
