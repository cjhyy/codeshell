import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { StampedMemo } from "../utils/file-stamp-memo.js";
import { SettingsManager, fullSettingsInputs } from "../settings/manager.js";
import { isProjectTrusted } from "../settings/project-trust.js";
import { getMergedCatalog, userCatalogPath } from "../model-catalog/index.js";
import { resolveInstance } from "../model-catalog/resolve.js";
import { resolveActiveWorkspaceProfileSelection } from "../profile/resolve.js";
import { readSessionProfileChoice, type ProfileChoice } from "../session/profile-choice.js";
import { modelEntriesFromConnections } from "./model-connections-pool.js";
import { ModelPool, type ModelEntry } from "../llm/model-pool.js";
import { keepExplicitEffort, withReasoningEffort } from "../llm/reasoning-effort.js";
import { capabilitiesForConfig } from "../llm/capabilities/index.js";
import { profileRuntimeModelKey } from "../session/execution-selection.js";
import { readWorkspaceProfile } from "../profile/store.js";
import { ConfigError } from "../exceptions.js";

/** Register catalog-backed text connections without selecting a shared pool entry. */
export function registerConfiguredTextModels(
  pool: ModelPool,
  settings: ReturnType<SettingsManager["get"]>,
): boolean {
  // Unified model catalog (统一模型接入方案 §6): register text
  // connections from settings.modelConnections[] into the pool — the
  // catalog-driven instance store is the sole source of model selection.
  // A connection's instance id becomes its pool key.
  const connections = (settings as { modelConnections?: unknown[] }).modelConnections;
  if (Array.isArray(connections) && connections.length) {
    const catalog = getMergedCatalog();
    const credentials = (settings as { credentials?: unknown[] }).credentials;
    for (const entry of modelEntriesFromConnections(
      connections as never[],
      (Array.isArray(credentials) ? credentials : []) as never[],
      catalog,
    )) {
      pool.register(entry);
    }
  }
  return Array.isArray(connections) && connections.length > 0;
}

/** Resolve a selection using this workspace's settings, never a foreign pool's credentials. */
export function resolveWorkspaceModelEntry(
  key: string,
  pool: ModelPool,
  manager: SettingsManager,
): ModelEntry | undefined {
  const pooled = pool.get(key);
  manager.invalidate();
  const settings = manager.get();
  const connections = (settings.modelConnections ?? []).filter((item) => item.id === key);
  if (!pooled?.configuredConnectionId && connections.length === 0) return pooled;
  if (connections.length !== 1 || connections[0].tag !== "text") return undefined;
  const entry = modelEntriesFromConnections(
    connections,
    settings.credentials ?? [],
    getMergedCatalog(),
  )[0];
  if (!entry || (entry.needsKey !== false && !entry.apiKey?.trim()))
    throw new ConfigError(`Selected model connection "${key}" is incomplete`);
  if (entry.needsKey === false && !entry.apiKey?.trim()) entry.apiKey = "codeshell-keyless";
  return entry;
}

/** Resolve the live request and its durable identity from the same workspace entry. */
export function prepareWorkspaceModel(
  key: string,
  current: import("../types.js").LLMConfig,
  pool: ModelPool,
  manager: SettingsManager,
) {
  const entry = resolveWorkspaceModelEntry(key, pool, manager);
  if (!entry)
    throw new ConfigError(
      `Selected model connection "${key}" is unavailable (no longer configured in this workspace)`,
    );
  const llm = keepExplicitEffort(current, pool.toLLMConfig(entry));
  // An SDK entry can have a pool key without a configured connection.
  const modelConnectionId = entry.configuredConnectionId;
  const assertCurrent = modelConnectionId
    ? () => {
        if (!isDeepStrictEqual(resolveWorkspaceModelEntry(key, pool, manager), entry))
          throw new ConfigError("Selected model connection changed before execution");
      }
    : undefined;
  return { llm, modelConnectionId, assertCurrent };
}

/** Internal host-to-engine consistency proof; never substitutes for workspace authorization. */
export interface ConfiguredTextModelIntent {
  id: string;
  expectedFingerprint: string;
}
export interface TurnModelIntent extends ConfiguredTextModelIntent {
  effort: string;
}

// Only ChatSession can create a scoped binding. Never trust a wire-supplied
// return connection, or let a normal configured selection acquire this scope.
export const turnScope = Symbol("turn model");
export interface ScopedModelIntent extends ConfiguredTextModelIntent {
  [turnScope]?: {
    effort: string;
    activeKey?: string;
    baseline?: { model: string; provider: string; modelConnectionId: string };
  };
}
export function isConfiguredTextModelIntent(value: unknown): value is ConfiguredTextModelIntent {
  if (!value || typeof value !== "object") return false;
  const v = value as ConfiguredTextModelIntent;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    v.id.length <= 512 &&
    !/[\r\n\0]/.test(v.id) &&
    typeof v.expectedFingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(v.expectedFingerprint)
  );
}
export function readConfiguredTextModelSource(
  cwd: string,
  selection?: string | ProfileChoice,
  projectTrusted?: boolean,
) {
  const manager = new SettingsManager(cwd, "full", projectTrusted);
  const sessionProfile = typeof selection === "string" ? selection : undefined;
  const profileChoice = typeof selection === "object" ? selection : undefined;
  return {
    settings: manager.get(),
    sessionProfile,
    profile: resolveActiveWorkspaceProfileSelection({
      cwd,
      sessionProfile,
      profileChoice,
      settings: manager,
    }),
    catalog: getMergedCatalog(),
  };
}
/** Native first turns only. The installed profile names a connection, never
 * credentials, a foreign pool entry, or a client-supplied model. The caller
 * commits this selection with the Session so a later run uses its binding. */
export function nativeProfileModel(cwd: string, name: string, projectTrusted?: boolean) {
  const profile = readWorkspaceProfile(name);
  if (!profile) throw Error("数字人已不可用，请刷新后重新选择。");
  if (!profile.runtime) return;
  if (profile.runtime.id !== "native") throw Error("此数字人使用外部运行时，请在桌面单聊中启动。");
  try {
    const source = readConfiguredTextModelSource(cwd, name, projectTrusted);
    const runtime = source.profile.profile?.runtime;
    if (!runtime || runtime.id !== "native" || source.profile.name !== name) throw Error();
    const keys = (source.settings.modelConnections ?? [])
      .filter((c) => c.tag === "text")
      .map((c) => c.id);
    const model = profileRuntimeModelKey(runtime, keys);
    const { llm } = configuredTextModelSnapshot(model, source);
    withReasoningEffort(llm, runtime.effort);
    return { model, ...(runtime.effort && { effort: runtime.effort }) };
  } catch {
    throw Error("数字人的模型或推理强度不可用，请检查数字人配置。");
  }
}

// Directory display only. Never cache a connection, credential, or permission
// to use a model. A selected profile has its own library, outside these stamps.
const directoryAvailability = new StampedMemo<readonly string[] | null>(16);
export function unavailableDirectoryModels(cwd: string, ids: readonly string[]) {
  if (!ids.length) return [];
  let source: ReturnType<typeof readConfiguredTextModelSource> | undefined;
  function read() {
    return (source ??= readConfiguredTextModelSource(cwd));
  }
  const check = () =>
    ids.filter((id) => {
      try {
        configuredTextModelSnapshot(id, read());
        return false;
      } catch {
        return true;
      }
    });
  try {
    const result = directoryAvailability.get(
      JSON.stringify([cwd, isProjectTrusted(cwd), ids]),
      [...fullSettingsInputs(cwd), userCatalogPath()],
      () => (read().profile.name ? null : check()),
    );
    return result ? [...result] : check();
  } catch {
    return [...ids];
  }
}
/** Same catalog/connection conversion as Desktop's pool, with no shared-pool mutation. */
export function configuredTextModelSnapshot(
  id: string,
  source: ReturnType<typeof readConfiguredTextModelSource>,
) {
  const { settings, profile, catalog } = source;
  if (profile.name && !profile.profile) throw new Error("Selected session profile is unavailable");
  const connections = (settings.modelConnections ?? []).filter((item) => item.id === id);
  const connection = connections[0];
  if (connections.length !== 1 || connection?.tag !== "text" || !connection.model.trim())
    throw new Error("Selected text connection is unavailable");
  const resolved = resolveInstance(connection, settings.credentials ?? [], catalog);
  const model = modelEntriesFromConnections([connection], settings.credentials ?? [], catalog)[0];
  if (
    !resolved ||
    !model ||
    resolved.entry.tag !== "text" ||
    (resolved.needsKey && !resolved.apiKey?.trim())
  )
    throw new Error("Selected text connection is incomplete");
  // Keyless catalog connections must neither inherit a process credential nor fail SDK validation.
  if (!resolved.needsKey && !model.apiKey?.trim()) model.apiKey = "codeshell-keyless";
  const llm = new ModelPool([model]).toLLMConfig(model);
  // A child inheriting this snapshot must not reinterpret this id in a different shared pool.
  delete llm.modelKey;
  const { reasoning: _default, ...identity } = model;
  const shape = capabilitiesForConfig(llm).reasoning;
  return {
    // A later change of the configured effort cannot replace an explicit one.
    // Credential, endpoint, protocol, model, other request fields and profile
    // must still describe the same connection at the physical claim.
    turnFingerprint: createHash("sha256")
      .update(
        JSON.stringify([
          connection.catalogId,
          connection.credentialId,
          identity,
          profile,
          settings.profile,
        ]),
      )
      .digest("hex"),
    supportsTurnEffort:
      !(
        shape.kind === "openai-effort" &&
        shape.noEffortWithTools &&
        llm.openaiApi !== "responses"
      ) &&
      (shape.kind === "openai-effort" || shape.kind === "openrouter-reasoning"),
    llm,
    workspaceProfile: profile.name,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([connection, resolved, model, profile, settings.profile]))
      .digest("hex"),
  };
}
export function resolveConfiguredTextModel(
  cwd: string,
  id: string,
  selection?: string | ProfileChoice,
  projectTrusted?: boolean,
) {
  return configuredTextModelSnapshot(
    id,
    readConfiguredTextModelSource(cwd, selection, projectTrusted),
  );
}

/** Per-Engine selection. Queued runs carry their own immutable proof instead of a mutable slot. */
export class ConfiguredTextModelBinding {
  id?: string;
  private restored = false;
  private pendingAtStart: unknown;
  supersedesPending(value: unknown) {
    return value === this.pendingAtStart;
  }
  snapshot(pending?: unknown) {
    this.pendingAtStart = pending;
    return { id: this.id, restored: this.restored };
  }
  restore(value: ReturnType<ConfiguredTextModelBinding["snapshot"]>) {
    this.id = value.id;
    this.restored = value.restored;
  }
  clear() {
    this.id = undefined;
    this.restored = true;
  }
  restorePersisted(
    state: import("../types.js").SessionState,
    cwd: string,
    pool: ModelPool,
    current: import("../types.js").LLMConfig,
    projectTrusted?: boolean,
  ) {
    if (state.modelConnectionId) {
      const fresh = resolveConfiguredTextModel(
        cwd,
        state.modelConnectionId,
        readSessionProfileChoice(state),
        projectTrusted,
      );
      this.id = state.modelConnectionId;
      this.restored = true;
      return fresh.llm;
    }
    this.clear();
    if (current.model === state.model && current.provider === state.provider) return current;
    const entry =
      pool.list().find((item) => item.model === state.model && item.provider === state.provider) ??
      pool.list().find((item) => item.model === state.model);
    if (!entry) throw new Error(`Persisted source model is no longer configured: ${state.model}`);
    return pool.toLLMConfig(entry);
  }
  prepare(
    options: import("./run-types.js").EngineRunOptions,
    cwd: string,
    profileChoice: ProfileChoice | undefined,
    manager: import("../session/session-manager.js").SessionManager,
    projectTrusted?: boolean,
  ): {
    replayed?: import("./types.js").EngineResult;
    llm?: import("../types.js").LLMConfig;
    assertCurrent?: () => void;
  } {
    const configured: ScopedModelIntent | undefined = options.configuredModel;
    if (configured && !isConfiguredTextModelIntent(configured))
      throw new Error("Invalid configured text intent");
    // Existing accepted input takes precedence over configuration changes, with no model side effect.
    if (
      configured &&
      options.sessionId &&
      options.clientMessageId &&
      manager.exists(options.sessionId)
    ) {
      const accepted = manager.resume(options.sessionId);
      if (accepted.transcript.hasClientMessageId(options.clientMessageId)) {
        const saved = accepted.transcript.findRunResultByClientMessageId(options.clientMessageId);
        return {
          replayed: saved
            ? { ...saved, replayed: true }
            : {
                reason: "replay_incomplete",
                text: "This input was already accepted; reload its saved result before sending again.",
                sessionId: options.sessionId,
                // Match ordinary duplicate admission. No receipt can attribute
                // session totals to this input, even on a model-specific retry.
                turnCount: 0,
                usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
              },
        };
      }
    }
    const persistedId =
      !this.restored && options.sessionId
        ? manager.readSessionState(options.sessionId)?.modelConnectionId
        : undefined;
    const id = configured?.id ?? this.id ?? persistedId;
    if (!id) {
      this.restored = true;
      return {};
    }
    const profileAtPreparation = options.sessionId
      ? manager.readSessionProfileChoice(options.sessionId)
      : undefined;
    const fresh = resolveConfiguredTextModel(cwd, id, profileChoice, projectTrusted);
    const scope = configured?.[turnScope];
    if (scope && configured) {
      if (!fresh.supportsTurnEffort || fresh.turnFingerprint !== configured.expectedFingerprint)
        throw new Error("Turn model connection changed before execution");
      const llm = withReasoningEffort(fresh.llm, scope.effort);
      const state = options.sessionId ? manager.readSessionState(options.sessionId) : undefined;
      const source = readConfiguredTextModelSource(cwd, profileChoice, projectTrusted);
      // Like an ordinary cold run, prefer the resumed session over the
      // worker's boot model. A real switch calls clear(), retiring persistedId.
      const key =
        persistedId ??
        scope.activeKey ??
        this.id ??
        state?.modelConnectionId ??
        source.settings.defaults?.text;
      if (!key) throw new Error("Cannot determine the session model");
      const base = configuredTextModelSnapshot(key, source);
      scope.baseline = {
        model: base.llm.model,
        provider: base.llm.provider,
        modelConnectionId: key,
      };
      // Keep the session binding even if restoring live metadata later fails.
      this.id = key;
      this.restored = true;
      return {
        llm,
        assertCurrent: () => {
          const current = options.sessionId
            ? manager.readSessionState(options.sessionId)
            : undefined;
          if (
            current?.modelConnectionId !== state?.modelConnectionId ||
            current?.model !== state?.model ||
            current?.provider !== state?.provider ||
            !isDeepStrictEqual(
              options.sessionId ? manager.readSessionProfileChoice(options.sessionId) : undefined,
              profileAtPreparation,
            ) ||
            resolveConfiguredTextModel(cwd, id, profileChoice, projectTrusted).turnFingerprint !==
              configured.expectedFingerprint
          )
            throw new Error("Session or turn model changed before execution");
        },
      };
    }
    if (configured && fresh.fingerprint !== configured.expectedFingerprint)
      throw new Error("Configured text connection changed before execution");
    this.id = id;
    this.restored = true;
    return {
      llm: fresh.llm,
      assertCurrent: () => {
        const persistedProfile = options.sessionId
          ? manager.readSessionProfileChoice(options.sessionId)
          : undefined;
        if (
          !isDeepStrictEqual(persistedProfile, profileAtPreparation) ||
          resolveConfiguredTextModel(cwd, id, profileChoice, projectTrusted).fingerprint !==
            fresh.fingerprint
        )
          throw new Error("Configured text connection changed before execution");
      },
    };
  }
}
