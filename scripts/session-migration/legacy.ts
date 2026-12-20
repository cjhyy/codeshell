import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { SessionState } from "@cjhyy/code-shell-core";
import {
  unassignedSessionProject,
  type SessionMetaPatch,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import { sessionPermission } from "@cjhyy/code-shell-host/session-v2";
import { validateMountedProjectRoot } from "../../packages/desktop/src/main/mounted-project-root.js";
import { normalizeExternalRuntimeModelKey } from "../../packages/desktop/src/shared/external-runtime-models.js";
import { isSessionModelKey } from "../../packages/desktop/src/shared/session-model-default.js";

// Read snapshots only. Starting Desktop's stores can import old preferences,
// rewrite a project registry or acquire locks next to the originals.
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function snapshot(path: string, label: string, optional = true) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file && optional) return;
  if (!file?.isFile() || file.size > 64 * 1024 * 1024)
    throw Error(`${label} must be a regular JSON file of at most 64 MiB`);
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
    if (object(value)) return value;
  } catch {
    /* Never print fragments of exported settings. */
  }
  throw Error(`Invalid ${label} JSON`);
}

function overrides(data: Record<string, unknown> | undefined, field: string) {
  const key = "codeshell.overrides." + field;
  const value = data?.[key];
  if (value === undefined) return {};
  try {
    const map = typeof value === "string" ? JSON.parse(value) : value;
    if (object(map)) return map;
  } catch {
    /* report the key, not the input */
  }
  throw Error(`Invalid ${key} map`);
}

function catalogRows(catalog: Record<string, unknown> | undefined) {
  const rows = new Map<string, Record<string, unknown> | null>();
  if (!catalog) return rows;
  if (catalog.version !== 1 || !object(catalog.indices))
    throw Error("Invalid session-catalog.json");
  for (const [project, index] of Object.entries(catalog.indices)) {
    if (!object(index) || !Array.isArray(index.sessions)) throw Error("Invalid catalog index");
    for (const row of index.sessions) {
      if (!object(row)) continue;
      const disk = row.engineSessionId ?? (row.pendingFirstRun ? undefined : row.id);
      if (typeof disk !== "string") continue;
      const key = project + "::" + disk;
      rows.set(key, rows.has(key) ? null : row);
    }
  }
  return rows;
}

export function readLegacy(home: string, localStorage?: string) {
  const desktop = join(home, "desktop");
  const rows = catalogRows(snapshot(join(desktop, "session-catalog.json"), "session-catalog.json"));
  const exportData = localStorage ? snapshot(localStorage, "localStorage", false) : undefined;
  const permissions = overrides(exportData, "permission");
  const models = overrides(exportData, "model");
  const registry = snapshot(join(desktop, "projects.json"), "projects.json");
  if (registry && (registry.version !== 2 || !Array.isArray(registry.projects)))
    throw Error("Invalid projects.json");
  const projects = (registry?.projects ?? []) as unknown[];

  return (state: SessionState, projectId: string) => {
    const unassigned = projectId === unassignedSessionProject;
    if (!unassigned && registry) {
      const project = projects.find((p) => object(p) && p.id === projectId);
      if (!object(project) || project.deletedAt != null || !Array.isArray(project.roots))
        throw Error("Project is removed or missing from projects.json");
      const root = project.roots.find((r) => r?.id === state.project?.mainRootId);
      if (
        !root ||
        typeof root.path !== "string" ||
        validateMountedProjectRoot(root).status !== "ok" ||
        realpathSync(root.path) !== realpathSync(state.cwd)
      )
        throw Error("Project mainRootId or mounted cwd does not match projects.json");
    }

    const projectKey = unassigned ? "__no_repo__" : projectId;
    const row = rows.get(projectKey + "::" + state.sessionId);
    if (row === null) throw Error("Ambiguous catalog rows for this engine session");
    if (
      row &&
      (typeof row.id !== "string" ||
        !row.id ||
        typeof row.title !== "string" ||
        row.title.length > 512 ||
        [row.pinned, row.archived].some((v) => v !== undefined && typeof v !== "boolean"))
    )
      throw Error("Invalid catalog id, title, pinned or archived field");
    const bucket = projectKey + "::" + (row?.id ?? state.sessionId);
    const meta: SessionMetaPatch = {};
    if (typeof row?.title === "string" && row.title.trim()) meta.customTitle = row.title;
    if (row?.pinned) meta.pinned = true;
    if (row?.archived || state.archivedAt !== undefined) meta.archived = true;

    const settings: SessionSettingChoices = {};
    if (Object.hasOwn(permissions, bucket)) {
      const permission = sessionPermission(permissions[bucket]);
      if (!permission) throw Error("Invalid localStorage permission override");
      settings.permission = permission;
    }
    const model = models[bucket];
    // Empty string is the old renderer's explicit "reselect" sentinel.
    if (model !== undefined && model !== "") {
      if (!isSessionModelKey(model)) throw Error("Invalid localStorage model override");
      settings.model = normalizeExternalRuntimeModelKey(model);
    }
    return {
      automation: row?.source === "automation",
      meta: Object.keys(meta).length ? meta : undefined,
      settings: Object.keys(settings).length ? settings : undefined,
    };
  };
}
