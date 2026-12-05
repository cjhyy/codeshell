import type { Credential } from "../credentials/types.js";
import { CredentialStore, type CredentialScope } from "../credentials/store.js";
import { OperationLedger } from "../operations/ledger.js";
import { isRemoteLinkCredential } from "./remote.js";
import { GITHUB_OPERATION_CONFLICT_SCOPE } from "./operation-recovery.js";

/** Explicit old Link ownership only. Arbitrary MCP/OAuth/model credentials are excluded. */
export function isLegacyLinkConnection(value: Credential): boolean {
  const meta = value.meta as (Credential["meta"] & { recordSchemaVersion?: unknown }) | undefined;
  if (
    !meta ||
    meta.recordSchemaVersion !== undefined ||
    typeof meta.linkProvider !== "string" ||
    !/^[a-z0-9_.-]{1,100}$/.test(meta.linkProvider) ||
    typeof meta.linkConnectionMethod !== "string" ||
    !meta.linkConnectionMethod
  )
    return false;
  return (
    (value.type === "link" &&
      meta.linkExecutionRuntime === "local" &&
      ["http-token", "cli"].includes(meta.linkExecutionBackend ?? "")) ||
    (value.type === "oauth" &&
      meta.agentExposable === false &&
      ((meta.linkExecutionRuntime === "server" &&
        meta.linkExecutionBackend === "remote" &&
        !!meta.linkRemoteIssuer &&
        !!meta.linkRemoteGrantId) ||
        (meta.linkExecutionRuntime === "local" && meta.linkExecutionBackend === "mcp")))
  );
}

export interface LegacyLinkCleanupEntry {
  id: string;
  provider: string;
  scope: CredentialScope;
  remote: boolean;
}

interface LegacyLinkCleanupOptions {
  store: CredentialStore;
  scope: "full" | CredentialScope;
  /** All operation roots sharing these credentials, including custom SDK roots. */
  operationRoots: readonly string[];
}

function candidates(store: CredentialStore, scope: LegacyLinkCleanupOptions["scope"]) {
  const layers: CredentialScope[] = scope === "full" ? ["user", "project"] : [scope];
  return layers.flatMap((layer) => {
    const result = store.listLayerWithStatus(layer);
    if (!result.readable) throw new Error("Legacy Link credential layer is unreadable");
    return result.credentials.filter(isLegacyLinkConnection).map((credential) => ({
      credential,
      scope: layer,
    }));
  });
}

/** No secrets, labels, private account identity or credential bytes in the preview. */
export function previewLegacyLinkCleanup(
  store: CredentialStore,
  scope: LegacyLinkCleanupOptions["scope"],
) {
  return candidates(store, scope).map(
    ({ credential, scope }): LegacyLinkCleanupEntry => ({
      id: credential.id,
      provider: credential.meta!.linkProvider!,
      scope,
      remote: isRemoteLinkCredential(credential),
    }),
  );
}

/**
 * Offline maintenance, after all Hosts/workers using these stores have stopped.
 * Deletes selected old records, never ledgers, sessions, files or external CLI logins.
 * Existing private remote retirement custody survives and remains retryable by the Host.
 */
export function cleanupLegacyLinkConnections(
  options: LegacyLinkCleanupOptions & {
    /** Synchronous hook for an offline maintenance caller. */
    onDisabled?: () => void;
  },
) {
  const cleanup = disableLegacyLinks(options);
  options.onDisabled?.();
  return cleanup.finish();
}

/** The Host must settle every admitted operation using the disabled entries before resolving. */
export async function cleanupLegacyLinkConnectionsOnline(
  options: LegacyLinkCleanupOptions & {
    drainDisabledConnections(entries: readonly LegacyLinkCleanupEntry[]): Promise<void>;
  },
) {
  const cleanup = disableLegacyLinks(options);
  if (cleanup.disabled.length) await options.drainDisabledConnections(cleanup.disabled);
  return cleanup.finish();
}

/** The returned plan holds the exact disabled records across detached store commits. */
export function disableLegacyLinks(
  options: LegacyLinkCleanupOptions & { ids?: ReadonlySet<string> },
) {
  if (!options.operationRoots.length)
    throw new Error("Operation roots are required for Link cleanup");
  const selected = candidates(options.store, options.scope).filter(
    ({ credential }) => !options.ids || options.ids.has(credential.id),
  );
  const ledgers = options.operationRoots.map((root) => new OperationLedger(root));
  for (const ledger of ledgers)
    ledger.setConflictScopeResolver("github", GITHUB_OPERATION_CONFLICT_SCOPE);
  const providers = new Set(selected.map(({ credential }) => credential.meta!.linkProvider!));
  const protectWrites = () => {
    for (const provider of providers)
      for (const ledger of ledgers) ledger.protectUnresolvedWrites(provider);
  };
  protectWrites();
  const disabled: typeof selected = [];
  const changed: LegacyLinkCleanupEntry[] = [];
  const entry = (credential: Credential, scope: CredentialScope): LegacyLinkCleanupEntry => ({
    id: credential.id,
    provider: credential.meta!.linkProvider!,
    scope,
    remote: isRemoteLinkCredential(credential),
  });
  for (const item of selected) {
    const next: Credential = {
      ...item.credential,
      autoUseByAI: false,
      exposeAsEnv: undefined,
      meta: { ...item.credential.meta, linkCleanupDisabled: true },
    };
    if (options.store.compareAndSwap(item.scope, item.credential.id, item.credential, next))
      disabled.push({ scope: item.scope, credential: next });
    else changed.push(entry(item.credential, item.scope));
  }
  return {
    disabled: disabled.map(({ credential, scope }) => entry(credential, scope)),
    finish(store = options.store) {
      // An admitted write may have become unresolved while its connection was being disabled.
      protectWrites();
      const removed: LegacyLinkCleanupEntry[] = [];
      const conflicts = [...changed];
      for (const { credential, scope } of disabled) {
        const remote = isRemoteLinkCredential(credential);
        // Project removal and user custody are separate writes. A failed removal leaves an
        // active matching grant, which the existing retirement claim refuses to revoke.
        if (remote && scope === "project") store.stageRemoteLinkRetirement(credential, Date.now());
        if (
          store.compareAndSwap(
            scope,
            credential.id,
            credential,
            null,
            remote && scope === "user" ? { retireExpected: true, now: Date.now() } : undefined,
          )
        )
          removed.push(entry(credential, scope));
        else conflicts.push(entry(credential, scope));
      }
      return {
        removed,
        changed: conflicts,
        remoteCleanupPending: store.remoteLinkRetirementCount(),
      };
    },
  };
}

export { linkExecutionFence } from "./execution-fence.js";
