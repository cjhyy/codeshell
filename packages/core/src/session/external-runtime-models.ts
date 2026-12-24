import { isSessionModelKey } from "./session-model-key.js";

/** Runtime identities a persisted Session model key can name. */
export type BuiltinExternalRuntimeKind = "codex" | "claude-code";
export type ExternalRuntimeKind = BuiltinExternalRuntimeKind | "acp";
export type RuntimeProtocol = "codex-app-server" | "claude-stream-json" | "acp";

/**
 * External Agent Runtimes as model choices.
 *
 * The product requirement is that picking Codex feels exactly like picking any
 * other model — one dropdown, no separate "backend" concept. A user should not
 * have to know that one entry drives an in-process Engine and another spawns
 * `codex app-server`.
 *
 * So the runtime is encoded INTO the model key, the way the cindy reference
 * implementation does it (`codex/gpt-6-astra`):
 *
 *     codex/gpt-6-astra        → CodexRuntime,      model gpt-6-astra
 *     claude-code/sonnet       → ClaudeCodeRuntime, model sonnet
 *     <anything without "/">   → native Engine, unchanged
 *
 * Making the key itself carry the routing information is what keeps the UI
 * untouched: `ModelPill` renders these like any other option, `onModelChange`
 * persists them like any other key, and only the send path has to branch.
 *
 * This module is the single source of truth for that encoding and is imported
 * by every client (to build options) and by the Host (to route a send). Parsing
 * it in two places would be the obvious way to let the two drift apart.
 */

/** Runtime kinds that can back a model entry. Mirrors ExternalRuntimeKind. */
export type ExternalRuntimeModelKind = ExternalRuntimeKind;

// Existing saved model keys use these two prefixes. Local entries use an
// explicit namespace so native model keys containing slashes keep their routing.
const PREFIXES: readonly BuiltinExternalRuntimeKind[] = ["codex", "claude-code"];
const LOCAL_PROTOCOLS = {
  "codex-app-server": "codex",
  "claude-stream-json": "claude-code",
  acp: "acp",
} as const satisfies Record<RuntimeProtocol, ExternalRuntimeKind>;

export function isBuiltinRuntimeId(id: unknown): id is BuiltinExternalRuntimeKind {
  return PREFIXES.some((kind) => kind === id);
}

export function localExternalRuntimeModelKey(
  protocol: RuntimeProtocol,
  id: string,
  model = "",
): string {
  return `external-runtime/${protocol}/${id}/${model}`;
}

/**
 * Runtime model lists do not always include context-window metadata. Keep
 * the context ring useful until a runtime/model reports a real window; an
 * explicit per-model value below always wins over this fallback.
 */
export const EXTERNAL_RUNTIME_FALLBACK_CONTEXT_TOKENS = 1_000_000;

/** 0.8.0 shipped these stale picker values; keep saved sessions usable after upgrade. */
const LEGACY_CODEX_MODELS: Readonly<Record<string, string>> = Object.freeze({
  "gpt-5.1-codex-max": "gpt-5.6-sol",
  "gpt-5.1-codex": "gpt-5.6-sol",
  "gpt-5.1": "gpt-5.6-sol",
});

export type ParsedExternalRuntimeModel = { model?: string } & (
  | { kind: BuiltinExternalRuntimeKind; runtimeId?: undefined }
  | { kind: ExternalRuntimeModelKind; runtimeId: string }
);

/** Normalize persisted 0.8.0 runtime keys without touching native model keys. */
export function normalizeExternalRuntimeModelKey(key: string): string {
  const legacyClaude = "claude-code/claude/";
  if (key.startsWith(legacyClaude)) return `claude-code/${key.slice(legacyClaude.length)}`;
  const prefix = "codex/";
  if (!key.startsWith(prefix)) return key;
  const model = key.slice(prefix.length).trim();
  const replacement = LEGACY_CODEX_MODELS[model];
  return replacement ? `${prefix}${replacement}` : key;
}

/** Recover legacy models only when their saved provider establishes the runtime. */
export function externalRuntimeModelKeyFromProvider(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  const parsed = parseExternalRuntimeModelKey(model);
  if (provider === "acp" || parsed?.kind === "acp") {
    return (provider === "acp" || provider === undefined) && parsed?.kind === "acp" && !parsed.model
      ? model
      : undefined;
  }
  if (model && parsed) return normalizeExternalRuntimeModelKey(model);
  if (provider === "claude-code" && model?.startsWith("claude/"))
    return `claude-code/${model.slice("claude/".length)}`;
  if (isBuiltinRuntimeId(provider))
    return normalizeExternalRuntimeModelKey(externalRuntimeModelKey(provider, model ?? ""));
}

function parseLocalRuntimeModelKey(key: string) {
  const local =
    /^external-runtime\/(codex-app-server|claude-stream-json|acp)\/([a-z][a-z0-9-]{0,62})\/(.*)$/s.exec(
      key,
    );
  if (!local) return;
  const [, protocol, runtimeId, model] = local;
  if (
    isBuiltinRuntimeId(runtimeId) ||
    runtimeId === "claude" ||
    (protocol === "acp" && runtimeId === "acp")
  ) {
    return;
  }
  return { protocol: protocol as RuntimeProtocol, runtimeId, model };
}

/** A described print runtime's next child needs a current Host launch admission. */
export function requiresExternalRuntimeTurnStart(key: string): boolean {
  return parseLocalRuntimeModelKey(key)?.protocol === "claude-stream-json";
}

/**
 * Parse a model key into a runtime + model, or `null` for native models.
 *
 * `null` is the important case: every existing model key in every user's
 * settings must keep resolving to the native Engine. The check is an exact
 * prefix match on a closed list rather than "contains a slash", because plenty
 * of legitimate native model ids contain slashes (`openrouter/auto`,
 * `anthropic/claude-3`). Treating those as external would silently reroute a
 * user's normal model to a runtime they never asked for.
 */
export function parseExternalRuntimeModelKey(
  key: string | null | undefined,
): ParsedExternalRuntimeModel | null {
  if (!key) return null;
  const local = parseLocalRuntimeModelKey(key);
  if (local) {
    const { protocol, runtimeId, model } = local;
    return {
      kind: LOCAL_PROTOCOLS[protocol],
      runtimeId,
      ...(model ? { model } : {}),
    };
  }
  key = normalizeExternalRuntimeModelKey(key);
  for (const kind of PREFIXES) {
    const prefix = `${kind}/`;
    if (!key.startsWith(prefix)) continue;
    const model = key.slice(prefix.length).trim();
    return model ? { kind, model } : { kind };
  }
  return null;
}

type PersistedSessionModel = {
  provider?: string;
  model?: string;
  modelConnectionId?: string;
};

/** Provider identity outranks the spelling of an arbitrary native model name. */
export function isPersistedExternalRuntime(state: PersistedSessionModel | undefined): boolean {
  if (isBuiltinRuntimeId(state?.provider) || state?.provider === "acp") return true;
  return (
    !state?.provider && !state?.modelConnectionId && !!parseExternalRuntimeModelKey(state?.model)
  );
}

export function persistedExternalRuntimeModelKey(
  state: PersistedSessionModel | undefined,
): string | undefined {
  if (!isPersistedExternalRuntime(state)) return undefined;
  return externalRuntimeModelKeyFromProvider(state?.provider, state?.model);
}

/** Exact persisted choice, or null when the user must choose a target again. */
export function persistedWorkbenchModelKey(meta: PersistedSessionModel): string | null {
  if (isPersistedExternalRuntime(meta)) {
    const key = persistedExternalRuntimeModelKey(meta);
    const model = parseExternalRuntimeModelKey(key);
    return key !== undefined && (model?.model || model?.runtimeId) ? key : null;
  }
  if (isSessionModelKey(meta.modelConnectionId) && !isExternalRuntimeModelKey(meta.modelConnectionId))
    return meta.modelConnectionId;
  // A provider with a missing model label is still a prior turn. A label or
  // provider alone cannot identify the connection that should get its history.
  return null;
}

/** Build the model key for a runtime + model id. Inverse of the parser. */
export function externalRuntimeModelKey(kind: BuiltinExternalRuntimeKind, model: string): string {
  return `${kind}/${model}`;
}

/** True when this key routes to an external runtime rather than the Engine. */
export function isExternalRuntimeModelKey(key: string | null | undefined): boolean {
  return parseExternalRuntimeModelKey(key) !== null;
}

export interface ExternalRuntimeModelEntry {
  key: string;
  label: string;
  provider: string;
  providerLabel?: string;
  kind: ExternalRuntimeModelKind;
  maxContextTokens: number;
  supportsVision: boolean;
  /** Present on models from the approved local runtime directory. */
  runtimeId?: string;
  presentationRevision?: string;
  /** When the current workspace's verified version needs to be checked again. */
  workspaceVersionExpiresAt?: number;
}


export function isRuntimeModelPresentationCurrent(
  entry: Pick<ExternalRuntimeModelEntry, "workspaceVersionExpiresAt">,
  now = Date.now(),
): boolean {
  return entry.workspaceVersionExpiresAt === undefined || entry.workspaceVersionExpiresAt > now;
}
