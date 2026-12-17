import { createHash } from "node:crypto";
import {
  sessionPermissionModes,
  unassignedSessionProject,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";

type Field = keyof SessionSettingChoices;
/** One readable layer of defaults, or `null` when it could not be read. An
 * unreadable layer is never treated as an empty one. */
export type SettingDefaultsLayer = SessionSettingChoices | null;
export type SessionSettingDefaults = {
  user: SettingDefaultsLayer;
  /** Absent for a Session without a project: it only follows the user's defaults. */
  project?: SettingDefaultsLayer;
};
export type ResolvedSessionSettings = {
  /** The Session's own choices, as stored. */
  settings: SessionSettingChoices;
  /** What the next turn runs with. A field in `unresolved` is left out. */
  effective: SessionSettingChoices;
  /** Fields that fell through to a layer that could not be read. Whoever starts
   * a turn must stop on these instead of running with a lower layer's value. */
  unresolved: Field[];
  /** Changes whenever the defaults that were consulted change. */
  defaultsRevision: string;
};

const PERMISSION_ALIASES: Readonly<Record<string, string>> = {
  bypass: "bypassPermissions",
  accept_edits: "acceptEdits",
};

/** The stored spelling of a permission, or undefined for a value no layer may use. */
export function sessionPermission(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const mode = PERMISSION_ALIASES[value] ?? value;
  return sessionPermissionModes.some((known) => known === mode) ? mode : undefined;
}

const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

/**
 * One defaults layer from values a settings file supplied. A missing value is
 * a missing default. A value that is present but unusable makes the whole
 * layer unreadable, so a damaged file cannot hand its place to a lower layer.
 */
export function settingDefaultsLayer(raw: {
  permission?: unknown;
  model?: unknown;
  effort?: unknown;
}): SettingDefaultsLayer {
  const layer: SessionSettingChoices = {};
  if (raw.permission != null) {
    const permission = sessionPermission(raw.permission);
    if (!permission) return null;
    layer.permission = permission;
  }
  if (raw.model != null) {
    if (!bounded(raw.model, 512)) return null;
    layer.model = raw.model;
  }
  if (raw.effort != null) {
    if (!bounded(raw.effort, 64)) return null;
    layer.effort = raw.effort;
  }
  return layer;
}

/**
 * Read the defaults a Session follows. Project defaults come only from the
 * main root the Session is actually authorized under, never from the
 * project's primary root. A Session without a project reads the user's
 * defaults alone, and a project Session whose root is not authorized has an
 * unreadable project layer rather than none.
 */
export function sessionSettingDefaults(
  session: { projectId: string; mainRoot?: string },
  read: {
    user(): SettingDefaultsLayer;
    project(mainRoot: string): SettingDefaultsLayer;
  },
): SessionSettingDefaults {
  const attempt = (load: () => SettingDefaultsLayer) => {
    try {
      return load();
    } catch {
      return null;
    }
  };
  const user = attempt(() => read.user());
  if (session.projectId === unassignedSessionProject) return { user };
  const { mainRoot } = session;
  return { user, project: mainRoot ? attempt(() => read.project(mainRoot)) : null };
}

/**
 * Explicit choice, then project default, then user default. A stored choice
 * that equals a default is still explicit and does not follow later changes
 * of that default. Effort belongs to its model: without an explicit effort,
 * only the layer that supplied the model can supply one.
 */
export function resolveSessionSettings(
  settings: SessionSettingChoices,
  defaults: SessionSettingDefaults,
): ResolvedSessionSettings {
  const layers = [...(defaults.project === undefined ? [] : [defaults.project]), defaults.user];
  const effective: SessionSettingChoices = {};
  const unresolved: Field[] = [];
  /** The first layer that has the field, or `null` once an unreadable layer is reached. */
  const inherited = (field: Field) => {
    for (const layer of layers) {
      if (!layer) return null;
      if (layer[field] !== undefined) return layer;
    }
    return undefined;
  };
  if (settings.permission !== undefined) effective.permission = settings.permission;
  else {
    const layer = inherited("permission");
    if (layer === null) unresolved.push("permission");
    else if (layer) effective.permission = layer.permission;
  }
  let modelLayer: SettingDefaultsLayer | undefined;
  if (settings.model !== undefined) effective.model = settings.model;
  else {
    modelLayer = inherited("model");
    if (modelLayer === null) unresolved.push("model");
    else if (modelLayer) effective.model = modelLayer.model;
  }
  if (settings.effort !== undefined) effective.effort = settings.effort;
  else if (modelLayer === null) unresolved.push("effort");
  else if (modelLayer?.effort !== undefined) effective.effort = modelLayer.effort;
  return {
    settings,
    effective,
    unresolved,
    defaultsRevision: createHash("sha256")
      .update(
        JSON.stringify(
          layers.map((layer) => layer && [layer.permission, layer.model, layer.effort]),
        ),
      )
      .digest("hex"),
  };
}
