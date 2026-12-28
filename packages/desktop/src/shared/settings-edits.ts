/** An edit carries its own observed value. Only the file owner applies it, with
 * the current layer loaded inside its cross-process lock. */
type Bag = Record<string, unknown>;
type Row = { id: string };
type Change<T> = { before: T | null; after: T | null };
type List = "disabledSkills" | "disabledPlugins" | "disabledAgents" | "disabledPanelApps";
type Directories = "writableRoots" | "deniedReads";
export type Members = { add: string[]; remove: string[] };
export type SettingsEdits = {
  lists?: Partial<Record<List, Members>>;
  detectedGitPath?: { before: string; after: string };
  hook?: Change<Bag> & { index: number };
  modelConnections?: Change<Row>[];
  credentials?: Change<Row>[];
  defaults?: Partial<
    Record<
      "text" | "image" | "video" | "audio" | "speech" | "auxText",
      Change<string> & { initial?: boolean; local?: boolean }
    >
  >;
  sandbox?: Partial<
    Record<Directories, Members> & Record<"mode" | "profile" | "network", Change<string>>
  >;
  search?: { id: string; before: Bag; after: Bag; active?: Change<string> };
};
export const SETTINGS_CONFLICT = "SETTINGS_EDIT_CONFLICT";
export const settingsEdit = (edits: SettingsEdits) => ({ $edit: edits });
export function members(before: string[], after: string[]): Members {
  const prior = new Set(before),
    current = new Set(after);
  return {
    add: [...current].filter((id) => !prior.has(id)),
    remove: [...prior].filter((id) => !current.has(id)),
  };
}
export function sameSetting(a: unknown, b: unknown) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
function conflict(): never {
  throw Error(SETTINGS_CONFLICT);
}
function valid(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid settings edit");
}
function record(value: unknown): Bag {
  valid(value && typeof value === "object" && !Array.isArray(value));
  return value as Bag;
}
function list(value: unknown) {
  if (value === undefined) return [];
  valid(Array.isArray(value));
  return [...value];
}
function keys(value: unknown, names: string[]) {
  const actual = Object.keys(record(value));
  valid(actual.every((key) => names.includes(key)));
  return actual;
}
function strings(value: unknown): string[] {
  valid(Array.isArray(value) && value.every((v) => typeof v === "string"));
  return value;
}
function changedMembers(current: unknown, edit: Members) {
  const next = new Set(strings(list(current)));
  for (const item of strings(edit.remove)) next.delete(item);
  for (const item of strings(edit.add)) next.add(item);
  return [...next];
}
function rows(current: unknown, edits: Change<Row>[]) {
  const next = list(current);
  valid(Array.isArray(edits));
  const byId = new Map<string, number>();
  next.forEach((item, i) => {
    valid(typeof item?.id === "string" && !byId.has(item.id));
    byId.set(item.id, i);
  });
  const touched = new Set<string>();
  for (const { before, after } of edits) {
    const id = (before ?? after)?.id;
    valid(typeof id === "string" && id && !touched.has(id));
    touched.add(id);
    const index = byId.get(id);
    if (!sameSetting(index === undefined ? null : next[index], before)) conflict();
    if (after !== null) valid(record(after).id === id);
    if (index === undefined) next.push(after);
    else next[index] = after;
  }
  return next.filter(Boolean) as Bag[];
}

function models(current: Bag, patch: Bag, edit: SettingsEdits) {
  const connections = rows(current.modelConnections, edit.modelConnections ?? []);
  const credentials = rows(current.credentials, edit.credentials ?? []);
  if (edit.modelConnections) patch.modelConnections = connections;
  if (edit.credentials) patch.credentials = credentials;
  const removed = new Set(
    edit.credentials?.filter((row) => !row.after).map((row) => row.before?.id),
  );
  const altered = new Set(edit.modelConnections?.map((row) => row.after?.id));
  for (const row of connections) {
    const ref = row.credentialId;
    if (
      typeof ref === "string" &&
      (removed.has(ref) ||
        (typeof row.id === "string" &&
          altered.has(row.id) &&
          !credentials.some((c) => c.id === ref)))
    )
      conflict();
  }
  if (edit.defaults) {
    const defaults = record(current.defaults ?? {}),
      next: Bag = {};
    for (const key of keys(edit.defaults, [
      "text",
      "image",
      "video",
      "audio",
      "speech",
      "auxText",
    ])) {
      const change = edit.defaults[key as keyof typeof edit.defaults]!;
      valid(change.after === null || typeof change.after === "string");
      if (change.initial && defaults[key]) continue;
      if (!sameSetting(defaults[key], change.before)) conflict();
      if (
        change.local &&
        change.after &&
        !connections.some(
          (row) => row.id === change.after && row.tag === (key === "auxText" ? "text" : key),
        )
      )
        conflict();
      next[key] = change.after;
    }
    patch.defaults = next;
  }
  const deleted = new Set(edit.modelConnections?.filter((c) => !c.after).map((c) => c.before?.id));
  for (const [key, id] of Object.entries(record(current.defaults ?? {}))) {
    if (typeof id === "string" && deleted.has(id) && !Object.hasOwn(patch.defaults ?? {}, key)) {
      if (!["text", "image", "video", "audio", "speech", "auxText"].includes(key)) continue;
      patch.defaults = { ...record(patch.defaults ?? {}), [key]: null };
    }
  }
}

function search(current: Bag, change: NonNullable<SettingsEdits["search"]>) {
  const prior = record(current.search ?? {}),
    providers = record(prior.providers ?? {});
  const id = change.id;
  const allowed = ["serper", "tavily", "searxng"];
  valid(allowed.includes(id));
  const row = record(providers[id] ?? {});
  const active = prior.provider === id;
  const values = {
    apiKey: row.apiKey || (active && prior.apiKey) || "",
    baseUrl: row.baseUrl || (active && prior.baseUrl) || "",
    lastProbe: row.lastProbe ?? undefined,
  };
  if (!sameSetting(values, change.before)) conflict();
  keys(change.after, ["apiKey", "baseUrl", "lastProbe"]);
  const update: Bag = { providers: { [id]: change.after } };
  if (change.active) {
    if ((prior.provider ?? "serper") !== change.active.before) conflict();
    valid(change.active.after === id);
    update.provider = id;
    // Preserve the previous provider's legacy-only credential on a default change.
    if (!active && typeof prior.provider === "string" && allowed.includes(prior.provider)) {
      const old = record(providers[prior.provider] ?? {}),
        keep: Bag = {};
      for (const field of ["apiKey", "baseUrl"])
        if (!old[field] && prior[field]) keep[field] = prior[field];
      if (Object.keys(keep).length) record(update.providers)[prior.provider] = keep;
    }
  }
  if (active || change.active || (!prior.provider && id === "serper")) {
    update.apiKey = change.after.apiKey ?? null;
    update.baseUrl = change.after.baseUrl ?? null;
    update.provider = id;
  }
  return update;
}

/** Only these settings have collection semantics. An edit can never name
 * an arbitrary path, project binding, permission rule or native consumer. */
export function expandSettingsEdit(current: Bag, patch: Bag): Bag {
  if (!Object.hasOwn(patch, "$edit")) return patch;
  valid(Object.keys(patch).length === 1);
  const edit = record(patch.$edit) as SettingsEdits;
  keys(edit, ["lists", "hook", "detectedGitPath", "modelConnections", "credentials", "defaults", "sandbox", "search"]);
  const next: Bag = {};
  if (edit.lists)
    for (const key of keys(edit.lists, [
      "disabledSkills",
      "disabledPlugins",
      "disabledAgents",
      "disabledPanelApps",
    ]))
      next[key] = changedMembers(current[key], edit.lists[key as List]!);
  if (edit.detectedGitPath) {
    const { before, after } = edit.detectedGitPath;
    valid(typeof before === "string" && typeof after === "string" && after.trim());
    const path = record(current.git ?? {}).path ?? "";
    if (path !== before && path !== after) conflict();
    next.git = { path: after };
  }
  if (edit.hook) {
    const hooks = list(current.hooks),
      { before, after, index } = edit.hook;
    if (after !== null) record(after);
    if (before === null) {
      valid(after);
      hooks.push(after);
    } else {
      valid(Number.isSafeInteger(index) && index >= 0);
      if (!sameSetting(hooks[index], record(before))) conflict();
      if (after === null) hooks.splice(index, 1);
      else hooks[index] = after;
    }
    next.hooks = hooks;
  }
  if (edit.modelConnections || edit.credentials || edit.defaults) models(current, next, edit);
  if (edit.sandbox) {
    const before = record(current.sandbox ?? {}),
      sandbox: Bag = {};
    for (const key of keys(edit.sandbox, [
      "mode",
      "profile",
      "network",
      "writableRoots",
      "deniedReads",
    ])) {
      if (key === "writableRoots" || key === "deniedReads") {
        const merged = changedMembers(before[key], edit.sandbox[key]!);
        sandbox[key] = merged.length ? merged : null;
      } else {
        const change = edit.sandbox[key as "mode" | "profile" | "network"]!;
        if (!sameSetting(before[key], change.before)) conflict();
        valid(change.after === null || typeof change.after === "string");
        sandbox[key] = change.after;
      }
    }
    next.sandbox = sandbox;
  }
  if (edit.search) next.search = search(current, edit.search);
  return next;
}

export const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export function applySettingsPatch(current: Bag, patch: Bag): Bag {
  return deepMerge(current, expandSettingsEdit(current, patch));
}

/**
 * Merge `b` into `a`, where a null in the patch means "delete this key".
 *
 * The delete must hold no matter what shape `a` had. It used to apply only when
 * the target already held an object at that key — otherwise the branch below
 * assigned the patch object verbatim, nulls included. A persisted null then
 * failed schema validation for the WHOLE settings file, and every reader that
 * fails closed on a parse error (e.g. panelAppPolicy) silently behaved as if the
 * project had configured nothing. `stripNulls` keeps the contract shape-agnostic
 * so no caller has to know whether a key already exists on disk.
 */
function deepMerge(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (FORBIDDEN_SETTING_KEYS.has(k)) continue;
    if (v === null) {
      delete out[k];
    } else if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof out[k] === "object" &&
      out[k] !== null &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = stripNulls(v);
    }
  }
  return out;
}

/** Drop null-valued keys from a plain object recursively; other values pass through. */
function stripNulls(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SETTING_KEYS.has(k)) continue;
    if (v === null) continue;
    out[k] = stripNulls(v);
  }
  return out;
}
