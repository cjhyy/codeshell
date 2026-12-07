import {
  currentWorkbenchText,
  useWorkbenchLanguage,
  type WorkbenchMessage,
} from "./workbench-i18n.js";
import { websiteLocale } from "./website-language.js";
import React from "react";
import { ApiError, browserId } from "./auth.js";
import { getApiWorkspace, getApiProject } from "./api-context.js";
import {
  cancelMcpProbe,
  deleteMcpServer,
  enableMcpServer,
  inheritMcpServer,
  makeMcpDraft,
  needsMcpSecretReuse,
  probeMcpServer,
  readMcpConfiguration,
  saveMcpServer,
  type HubMcpConfiguration,
  type HubMcpServer,
  type McpDraft,
  mcpKeyLabels,
  type McpKeyField,
  type McpKeyRow,
  type McpProbeResult,
} from "./mcp-configuration.js";
import "./hub-mcp.css";

interface Props {
  onAuthLost: () => void;
  onConfigurationChange?: () => void;
  configurationVersion?: number;
  onDirtyChange?: (dirty: boolean) => void;
}
type Save = (
  operation: (signal: AbortSignal) => Promise<HubMcpConfiguration>,
  message?: string,
  onError?: (cause: unknown) => void,
) => Promise<boolean>;

interface McpFocusLease {
  source: HTMLElement;
  cancelled: boolean;
}

/** Native disabling may leave BODY focused; an explicit handoff cancels recovery. */
function useMcpOperationFocus() {
  const live = React.useRef(false);
  const leases = React.useRef(new Set<McpFocusLease>());
  React.useLayoutEffect(() => {
    live.current = true;
    const handoff = (event: Event) => {
      const target =
        event instanceof FocusEvent && event.type === "focusout"
          ? event.relatedTarget
          : event.target;
      if (!(target instanceof Node) || (target === document.body && event.type !== "pointerdown"))
        return;
      for (const lease of leases.current) {
        if (!lease.source.contains(target)) lease.cancelled = true;
      }
    };
    const blur = () => {
      for (const lease of leases.current) lease.cancelled = true;
    };
    document.addEventListener("focusin", handoff, true);
    document.addEventListener("focusout", handoff, true);
    document.addEventListener("pointerdown", handoff, true);
    window.addEventListener("blur", blur);
    return () => {
      live.current = false;
      blur();
      leases.current.clear();
      document.removeEventListener("focusin", handoff, true);
      document.removeEventListener("focusout", handoff, true);
      document.removeEventListener("pointerdown", handoff, true);
      window.removeEventListener("blur", blur);
    };
  }, []);
  const capture = React.useCallback((scope: HTMLElement | null): McpFocusLease | null => {
    const source = document.activeElement;
    if (!(source instanceof HTMLElement) || source === document.body || !scope?.contains(source))
      return null;
    const lease = { source, cancelled: false };
    leases.current.add(lease);
    return lease;
  }, []);
  const discard = React.useCallback((lease: McpFocusLease | null) => {
    if (!lease) return;
    lease.cancelled = true;
    leases.current.delete(lease);
  }, []);
  const finish = React.useCallback(
    (lease: McpFocusLease | null, target: HTMLElement | null) => {
      const active = document.activeElement;
      const owned =
        live.current &&
        lease &&
        !lease.cancelled &&
        (active === document.body || active === lease.source || !active?.isConnected);
      discard(lease);
      if (owned && target?.isConnected && !target.matches(":disabled")) {
        target.focus();
        if (target.classList.contains("hub-mcp-operation-error"))
          target.scrollIntoView({ block: "center", inline: "nearest" });
      }
    },
    [discard],
  );
  return { capture, discard, finish };
}
const sourceLabels = {
  local: "manageMcpLocalScope",
  project: "manageWorkspaceConfiguration",
  user: "manageMcpUserScope",
  managed: "manageMcpManagedScope",
  plugin: "manageMcpPluginScope",
} as const satisfies Record<HubMcpServer["scope"], WorkbenchMessage>;

/** Full MCP settings view, mounted inside HubSettings so typography/navigation stay shared. */
export function HubMcp({
  onAuthLost,
  onConfigurationChange,
  configurationVersion = 0,
  onDirtyChange,
}: Props) {
  const { translate } = useWorkbenchLanguage();
  const [configuration, setConfiguration] = React.useState<HubMcpConfiguration | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [draftDirty, setDraftDirty] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [editing, setEditing] = React.useState<
    { kind: "new" } | { kind: "edit"; name: string; original: HubMcpServer } | null
  >(null);
  const [deleting, setDeleting] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<Record<string, McpProbeResult>>({});
  const [probing, setProbing] = React.useState<string | null>(null);
  const [reload, setReload] = React.useState(0);
  const callbacks = React.useRef({ onAuthLost, onConfigurationChange, onDirtyChange });
  callbacks.current = { onAuthLost, onConfigurationChange, onDirtyChange };
  const mounted = React.useRef(false);
  const readController = React.useRef<AbortController | null>(null);
  const writeController = React.useRef<AbortController | null>(null);
  const probeController = React.useRef<{
    name: string;
    workspace?: string;
    projectId: string | null;
    controller: AbortController;
  } | null>(null);
  const revision = React.useRef(0);
  // Bumped whenever a different configuration snapshot is shown. A probe answer
  // belongs to the snapshot it started under and is dropped after a change.
  const configurationGeneration = React.useRef(0);
  const refreshQueued = React.useRef(false);
  const previousVersion = React.useRef(configurationVersion);
  const focus = useMcpOperationFocus();
  const scope = React.useRef<HTMLDivElement>(null);
  const addButton = React.useRef<HTMLButtonElement>(null);
  const searchInput = React.useRef<HTMLInputElement>(null);
  const editorOpener = React.useRef<HTMLButtonElement | null>(null);
  const editorOpenerName = React.useRef<string | null>(null);
  const editButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const editorInitialFocus = React.useRef<McpFocusLease | null>(null);
  const editorReturnFocus = React.useRef<McpFocusLease | null>(null);
  const removeOpener = React.useRef<HTMLButtonElement | null>(null);
  const removeInitialFocus = React.useRef<McpFocusLease | null>(null);
  const removeReturnFocus = React.useRef<McpFocusLease | null>(null);
  const cancelRemoval = React.useRef<HTMLButtonElement>(null);
  const removalErrorRef = React.useRef<HTMLParagraphElement>(null);
  const removalPending = React.useRef(false);
  const [removalError, setRemovalError] = React.useState("");
  const [removalFinished, setRemovalFinished] = React.useState<{
    lease: McpFocusLease | null;
    name: string;
    ok: boolean;
  } | null>(null);

  React.useEffect(() => {
    callbacks.current.onDirtyChange?.(draftDirty || busy);
  }, [draftDirty, busy]);

  const report = React.useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) callbacks.current.onAuthLost();
    else
      setError(
        cause instanceof Error ? cause.message : currentWorkbenchText("manageMcpOperationFailed"),
      );
  }, []);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      callbacks.current.onDirtyChange?.(false);
      writeController.current?.abort();
      const active = probeController.current;
      if (active) {
        active.controller.abort();
        void cancelMcpProbe(active.name, active.workspace, active.projectId).catch(() => {});
      }
    };
  }, []);
  React.useEffect(() => {
    if (previousVersion.current === configurationVersion) return;
    previousVersion.current = configurationVersion;
    if (writeController.current) refreshQueued.current = true;
    else setReload((value) => value + 1);
  }, [configurationVersion]);
  React.useEffect(() => {
    const controller = new AbortController();
    readController.current = controller;
    const readStarted = Date.now();
    const current = ++revision.current;
    setLoading(true);
    setError("");
    void readMcpConfiguration(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && current === revision.current) {
          configurationGeneration.current += 1;
          setConfiguration(value);
          setResults((previous) =>
            Object.fromEntries(
              Object.entries(previous).filter(
                ([, result]) => Date.parse(result.checkedAt) >= readStarted,
              ),
            ),
          );
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted && current === revision.current) report(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted && current === revision.current) setLoading(false);
      });
    return () => controller.abort();
  }, [reload, report]);

  const save: Save = async (operation, message = translate("manageMcpSaved"), onError) => {
    if (writeController.current || probeController.current) return false;
    readController.current?.abort();
    const current = ++revision.current;
    const controller = new AbortController();
    writeController.current = controller;
    setBusy(true);
    setLoading(false);
    setError("");
    setNotice("");
    try {
      const value = await operation(controller.signal);
      if (!mounted.current || controller.signal.aborted || current !== revision.current)
        return false;
      configurationGeneration.current += 1;
      setConfiguration(value);
      setResults({});
      setNotice(message);
      callbacks.current.onConfigurationChange?.();
      return true;
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) {
        if (onError && !(cause instanceof ApiError && cause.status === 401)) onError(cause);
        else report(cause);
      }
      return false;
    } finally {
      if (writeController.current === controller) writeController.current = null;
      if (mounted.current && !controller.signal.aborted) {
        setBusy(false);
        if (refreshQueued.current) {
          refreshQueued.current = false;
          setLoading(true);
          setReload((value) => value + 1);
        }
      }
    }
  };

  const probe = async (name: string) => {
    if (probeController.current || writeController.current) return;
    const controller = new AbortController();
    probeController.current = {
      name,
      controller,
      workspace: getApiWorkspace() ?? "",
      projectId: getApiProject(),
    };
    setProbing(name);
    setError("");
    setNotice("");
    setResults((previous) => {
      const next = { ...previous };
      delete next[name];
      return next;
    });
    const generation = configurationGeneration.current;
    try {
      const result = await probeMcpServer(name, controller.signal);
      if (
        mounted.current &&
        !controller.signal.aborted &&
        generation === configurationGeneration.current
      )
        setResults((previous) => ({ ...previous, [name]: result }));
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) report(cause);
    } finally {
      if (probeController.current?.controller === controller) probeController.current = null;
      if (mounted.current) setProbing(null);
    }
  };
  const cancelProbe = async () => {
    const active = probeController.current;
    if (!active) return;
    try {
      await cancelMcpProbe(active.name, active.workspace, active.projectId);
    } catch (cause) {
      if (mounted.current) report(cause);
    } finally {
      active.controller.abort();
      if (probeController.current === active) probeController.current = null;
      if (mounted.current) {
        setProbing(null);
        setResults((previous) => ({
          ...previous,
          [active.name]: {
            name: active.name,
            status: "cancelled",
            checkedAt: new Date().toISOString(),
            durationMs: 0,
            error: { code: "cancelled", message: translate("manageMcpTestCancelled") },
          },
        }));
      }
    }
  };
  const disabled = busy || loading || probing !== null;
  React.useEffect(() => {
    if (
      deleting &&
      configuration &&
      !configuration.servers.some((server) => server.name === deleting)
    )
      setDeleting(null);
  }, [configuration, deleting]);
  React.useLayoutEffect(() => {
    if (disabled) return;
    if (editing === null && editorReturnFocus.current) {
      const target = editorOpener.current?.isConnected
        ? editorOpener.current
        : editorOpenerName.current
          ? editButtons.current.get(editorOpenerName.current)
          : null;
      focus.finish(
        editorReturnFocus.current,
        target?.isConnected && !target.disabled
          ? target
          : (addButton.current ?? searchInput.current),
      );
      editorReturnFocus.current = null;
    }
    if (deleting && removeInitialFocus.current) {
      focus.finish(removeInitialFocus.current, cancelRemoval.current);
      removeInitialFocus.current = null;
    }
    if (!deleting && removeReturnFocus.current) {
      const target = removeOpener.current;
      focus.finish(
        removeReturnFocus.current,
        target?.isConnected && !target.disabled ? target : searchInput.current,
      );
      removeReturnFocus.current = null;
    }
    if (removalFinished) {
      const targetGone = !configuration?.servers.some(
        (server) => server.name === removalFinished.name,
      );
      // A queued refresh can remove the old card. Let its confirmation cleanup
      // mount the local receipt before consuming this operation's focus lease.
      if (!removalFinished.ok && targetGone && deleting === removalFinished.name) return;
      setRemovalFinished(null);
      removalPending.current = false;
      if (deleting !== removalFinished.name && !(targetGone && deleting === null))
        focus.discard(removalFinished.lease);
      else if (removalFinished.ok) {
        removeReturnFocus.current = removalFinished.lease;
        setDeleting(null);
      } else
        focus.finish(
          removalFinished.lease,
          removalErrorRef.current ?? cancelRemoval.current ?? searchInput.current,
        );
    }
  }, [configuration, deleting, disabled, editing, focus, removalFinished]);
  const openEditor = (next: NonNullable<typeof editing>, opener: HTMLButtonElement) => {
    editorOpener.current = opener;
    editorOpenerName.current = next.kind === "edit" ? next.name : null;
    focus.discard(editorInitialFocus.current);
    editorInitialFocus.current = focus.capture(scope.current);
    setEditing(next);
  };
  const closeEditor = (lease: McpFocusLease | null) => {
    editorReturnFocus.current = lease;
    setEditing(null);
  };
  const editorReady = (target: HTMLElement | null) => {
    focus.finish(editorInitialFocus.current, target);
    editorInitialFocus.current = null;
  };
  const needle = query.trim().toLocaleLowerCase();
  const available = [...(configuration?.servers ?? [])];
  // An external deletion must not unmount an editor and discard unsaved secret fields.
  if (editing?.kind === "edit" && !available.some((server) => server.name === editing.name))
    available.push(editing.original);
  const servers = available.filter(
    (server) =>
      !needle ||
      server.name.toLocaleLowerCase().includes(needle) ||
      (editing?.kind === "edit" && editing.name === server.name),
  );
  const edited =
    editing?.kind === "edit" ? available.find((server) => server.name === editing.name) : undefined;

  return (
    <div ref={scope} className="hub-mcp">
      <div className="config-section-heading hub-mcp-toolbar">
        <label className="config-search">
          <span aria-hidden="true">⌕</span>
          <input
            ref={searchInput}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={translate("manageSearchMcpPlaceholder")}
            aria-label={translate("manageSearchMcp")}
          />
        </label>
        <div className="hub-mcp-toolbar-actions">
          <button
            className="config-button config-button-quiet"
            disabled={disabled}
            onClick={() => setReload((value) => value + 1)}
          >
            {translate("manageRefreshMcp")}
          </button>
          <button
            ref={addButton}
            className="config-button"
            disabled={disabled || editing !== null}
            onClick={(event) => openEditor({ kind: "new" }, event.currentTarget)}
          >
            {translate("manageAddMcp")}
          </button>
        </div>
      </div>
      {error && (
        <p className="config-message config-error" role="alert">
          {error}
        </p>
      )}
      {!deleting && removalError && (
        <p
          ref={removalErrorRef}
          className="config-message config-error hub-mcp-operation-error"
          role="alert"
          tabIndex={0}
          aria-label={translate("manageMcpRemoveFailed")}
        >
          {removalError}
        </p>
      )}
      {notice && (
        <p className="config-message config-success" role="status">
          {notice}
        </p>
      )}
      {busy && (
        <p className="config-help" role="status">
          {translate("manageMcpSaving")}
        </p>
      )}
      {loading && !configuration && (
        <p className="config-help" role="status">
          {translate("manageMcpLoading")}
        </p>
      )}
      {editing?.kind === "new" && (
        <div className="config-card hub-mcp-editor-card">
          <h2>{translate("manageAddMcpServer")}</h2>
          <McpEditor
            disabled={disabled}
            save={save}
            focus={focus}
            onReady={editorReady}
            onDone={closeEditor}
            onProbe={(name) => void probe(name)}
            onDirtyChange={setDraftDirty}
          />
        </div>
      )}
      {!servers.length && configuration && editing?.kind !== "new" && (
        <div className="config-empty">
          <span aria-hidden="true">⌘</span>
          <h3>{needle ? translate("manageNoMatchingMcp") : translate("manageMcpConnectTools")}</h3>
          <p>
            {needle ? translate("manageMcpTryAnotherName") : translate("manageMcpEmptyAddHint")}
          </p>
        </div>
      )}
      <div className="hub-mcp-list">
        {servers.map((server) => (
          <article className="config-card hub-mcp-card" key={server.name}>
            <div className="hub-mcp-card-head">
              <span className="config-row-icon" aria-hidden="true">
                ⌘
              </span>
              <div className="config-row-copy">
                <strong>{server.name}</strong>
                <span>
                  {server.transport === "stdio"
                    ? translate("manageMcpLocalCommand")
                    : server.transport === "inprocess"
                      ? translate("manageMcpBuiltInTools")
                      : translate("manageMcpHttpService")}{" "}
                  · {translate(sourceLabels[server.scope])}
                </span>
              </div>
              <button
                className="config-switch"
                type="button"
                role="switch"
                aria-checked={server.enabled}
                aria-label={`${server.enabled ? translate("manageDisable") : translate("manageEnable")} MCP ${server.name}`}
                disabled={disabled || server.pluginDisabled}
                onClick={() =>
                  void save((signal) => enableMcpServer(server.name, !server.enabled, signal))
                }
              >
                <span />
              </button>
            </div>
            {editing?.kind === "edit" && editing.name === server.name && edited ? (
              <McpEditor
                key={server.name}
                server={edited}
                disabled={disabled}
                save={save}
                focus={focus}
                onReady={editorReady}
                onDone={closeEditor}
                onProbe={(name) => void probe(name)}
                onDirtyChange={setDraftDirty}
              />
            ) : (
              <>
                <p className="hub-mcp-endpoint">
                  <code>
                    {server.transport === "stdio"
                      ? server.command
                      : server.url || translate("manageProvidedByWorker")}
                  </code>
                  {server.argsCount > 0 && (
                    <span>{translate("manageMcpSavedArgs", { 0: server.argsCount })}</span>
                  )}
                </p>
                <div className="hub-mcp-metadata">
                  <span className={`config-badge${server.enabled ? " config-badge-accent" : ""}`}>
                    {server.enabled
                      ? translate("manageMcpConfiguredEnabled")
                      : translate("manageMcpConfiguredDisabled")}
                  </span>
                  {server.envKeys.length > 0 && (
                    <span>{translate("manageMcpEnvCount", { 0: server.envKeys.length })}</span>
                  )}
                  {(server.headerKeys.length > 0 ||
                    server.credentialRef ||
                    server.bearerTokenEnvVar ||
                    Object.keys(server.envHeaders).length > 0) && (
                    <span>{translate("manageMcpAuthenticationConfigured")}</span>
                  )}
                  {server.hasLocalOverride && <span>{translate("manageMcpLocalOverride")}</span>}
                </div>
                {server.source === "plugin" && (
                  <p className="config-help">
                    {server.pluginDisabled
                      ? translate("manageMcpPluginDisabled")
                      : translate("manageMcpPluginConnection")}
                  </p>
                )}
                <div className="hub-mcp-card-actions">
                  {probing === server.name ? (
                    <button className="config-button" onClick={() => void cancelProbe()}>
                      {translate("manageCancelTest")}
                    </button>
                  ) : (
                    <button
                      className="config-button"
                      disabled={
                        disabled || server.pluginDisabled || server.transport === "inprocess"
                      }
                      onClick={() => void probe(server.name)}
                    >
                      {translate("manageTestConnection")}
                    </button>
                  )}
                  {server.editable && (
                    <button
                      ref={(node) => {
                        if (node) editButtons.current.set(server.name, node);
                        else editButtons.current.delete(server.name);
                      }}
                      className="config-button config-button-quiet"
                      disabled={disabled || editing !== null}
                      onClick={(event) => {
                        setDeleting(null);
                        openEditor(
                          { kind: "edit", name: server.name, original: server },
                          event.currentTarget,
                        );
                      }}
                    >
                      {translate("manageEdit")}
                    </button>
                  )}
                  {server.hasLocalOverride && (
                    <button
                      className="config-button config-button-quiet"
                      disabled={disabled}
                      onClick={() =>
                        void save(
                          (signal) => inheritMcpServer(server.name, signal),
                          translate("manageMcpInheritanceRestored"),
                        )
                      }
                    >
                      {translate("manageRestoreInheritance")}
                    </button>
                  )}
                  {server.deletable && (
                    <button
                      className="config-button config-button-quiet hub-mcp-remove"
                      disabled={disabled || editing !== null}
                      onClick={(event) => {
                        removeOpener.current = event.currentTarget;
                        removeInitialFocus.current = focus.capture(scope.current);
                        setRemovalError("");
                        setDeleting(server.name);
                      }}
                    >
                      {translate("manageRemove")}
                    </button>
                  )}
                </div>
                {deleting === server.name && (
                  <div className="hub-mcp-delete" role={removalError ? undefined : "alert"}>
                    <span>{translate("manageMcpRemoveQuestion", { 0: server.name })}</span>
                    {removalError && (
                      <p
                        ref={removalErrorRef}
                        className="config-message config-error hub-mcp-operation-error"
                        role="alert"
                        tabIndex={0}
                        aria-label={translate("manageMcpRemoveFailed")}
                      >
                        {removalError}
                      </p>
                    )}
                    <div>
                      <button
                        ref={cancelRemoval}
                        className="config-button config-button-quiet"
                        disabled={disabled}
                        onClick={() => {
                          removeReturnFocus.current = focus.capture(scope.current);
                          setDeleting(null);
                          setRemovalError("");
                        }}
                      >
                        {translate("cancel")}
                      </button>
                      <button
                        className="config-button hub-mcp-remove"
                        disabled={disabled}
                        onClick={async () => {
                          if (disabled || removalPending.current) return;
                          removalPending.current = true;
                          const lease = focus.capture(scope.current);
                          setRemovalError("");
                          const ok = await save(
                            (signal) => deleteMcpServer(server.name, signal),
                            translate("manageMcpRemovedFromWorkspace"),
                            (cause) =>
                              setRemovalError(
                                cause instanceof Error
                                  ? cause.message
                                  : translate("manageMcpOperationFailed"),
                              ),
                          );
                          if (mounted.current) setRemovalFinished({ lease, name: server.name, ok });
                        }}
                      >
                        {translate("manageConfirmRemoval")}
                      </button>
                    </div>
                  </div>
                )}
                {probing === server.name && (
                  <p className="hub-mcp-probing" role="status">
                    {translate("manageMcpTestingAndListing")}
                  </p>
                )}
                {results[server.name] && <ProbeResult result={results[server.name]!} />}
              </>
            )}
          </article>
        ))}
      </div>
      {!!configuration?.removed.length && (
        <details className="hub-mcp-removed">
          <summary>
            {translate("manageMcpRemovedList", { 0: configuration.removed.length })}
          </summary>
          {configuration.removed.map((item) => (
            <div className="hub-mcp-removed-row" key={item.name}>
              <span>{item.name}</span>
              <button
                className="config-button config-button-quiet"
                disabled={disabled}
                onClick={() =>
                  void save(
                    (signal) => inheritMcpServer(item.name, signal),
                    translate("manageMcpRestored"),
                  )
                }
              >
                {translate("manageRestoreInheritance")}
              </button>
            </div>
          ))}
        </details>
      )}
      <p className="config-help hub-mcp-explanation">
        {translate("manageMcpExecutionExplanation")}
      </p>
    </div>
  );
}

function McpEditor({
  server,
  disabled,
  save,
  focus,
  onReady,
  onDone,
  onProbe,
  onDirtyChange,
}: {
  server?: HubMcpServer;
  disabled: boolean;
  save: Save;
  focus: ReturnType<typeof useMcpOperationFocus>;
  onReady: (target: HTMLElement | null) => void;
  onDone: (lease: McpFocusLease | null) => void;
  onProbe: (name: string) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { translate } = useWorkbenchLanguage();
  // Preserve the editing baseline across external refreshes so untouched fields never overwrite another device's changes.
  const original = React.useRef(server).current;
  const formRef = React.useRef<HTMLFormElement>(null);
  const nameRef = React.useRef<HTMLInputElement>(null);
  const commandRef = React.useRef<HTMLInputElement>(null);
  const urlRef = React.useRef<HTMLInputElement>(null);
  const errorRef = React.useRef<HTMLParagraphElement>(null);
  const live = React.useRef(false);
  const pending = React.useRef(false);
  const [finished, setFinished] = React.useState<{
    lease: McpFocusLease | null;
    ok: boolean;
    testAfter: boolean;
  } | null>(null);
  React.useLayoutEffect(() => {
    live.current = true;
    onReady(original ? (commandRef.current ?? urlRef.current) : nameRef.current);
    return () => {
      live.current = false;
    };
  }, []);
  const [draft, setDraft] = React.useState(() => makeMcpDraft(original));
  const baseline = React.useRef(JSON.stringify(draft)).current;
  const dirty = JSON.stringify(draft) !== baseline;
  React.useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  React.useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const [error, setError] = React.useState("");
  const patch = <K extends keyof McpDraft>(field: K, value: McpDraft[K]) =>
    setDraft((previous) => ({ ...previous, [field]: value }));
  const reuse = needsMcpSecretReuse(draft, original);
  const stdio = draft.transport === "stdio";
  React.useLayoutEffect(() => {
    if (disabled || !finished) return;
    setFinished(null);
    pending.current = false;
    if (finished.ok) {
      onDone(finished.lease);
      if (finished.testAfter) onProbe(draft.name.trim());
    } else
      focus.finish(
        finished.lease,
        errorRef.current ?? commandRef.current ?? urlRef.current ?? nameRef.current,
      );
  }, [disabled, draft.name, finished, focus, onDone, onProbe]);
  return (
    <form
      ref={formRef}
      className="hub-mcp-editor"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || pending.current) return;
        pending.current = true;
        const lease = focus.capture(formRef.current);
        setError("");
        const testAfter =
          (event.nativeEvent as SubmitEvent).submitter?.getAttribute("data-probe") === "true";
        try {
          const ok = await save(
            (signal) => saveMcpServer(draft, original, signal),
            undefined,
            (cause) => {
              if (live.current)
                setError(cause instanceof Error ? cause.message : translate("manageCheckInput"));
            },
          );
          if (live.current) setFinished({ lease, ok, testAfter });
          else focus.discard(lease);
        } catch (cause) {
          if (live.current) {
            setError(cause instanceof Error ? cause.message : translate("manageCheckInput"));
            setFinished({ lease, ok: false, testAfter });
          } else focus.discard(lease);
        }
      }}
    >
      <fieldset disabled={disabled}>
        <legend className="config-sr-only">
          {original
            ? translate("manageEditMcpServer", { 0: original.name })
            : translate("manageNewMcpServer")}
        </legend>
        <div className="config-form-grid">
          <label>
            <span>{translate("manageMcpServerName")}</span>
            <input
              ref={nameRef}
              required
              readOnly={!!original}
              maxLength={128}
              pattern="[A-Za-z0-9][A-Za-z0-9._:\-]*"
              value={draft.name}
              onChange={(event) => patch("name", event.target.value)}
              placeholder={translate("manageMcpServerNameExample")}
            />
          </label>
          <label>
            <span>{translate("manageMcpTransport")}</span>
            <select
              aria-label={translate("manageMcpTransport")}
              value={draft.transport}
              onChange={(event) => patch("transport", event.target.value)}
            >
              <option value="stdio">{translate("manageMcpStdio")}</option>
              <option value="streamable-http">HTTP（Streamable HTTP）</option>
              {original?.transport === "sse" && (
                <option value="sse">{translate("manageMcpExistingSse")}</option>
              )}
            </select>
          </label>
          {stdio ? (
            <>
              <label className="config-full-width">
                <span>{translate("manageMcpCommand")}</span>
                <input
                  ref={commandRef}
                  required
                  aria-label={translate("manageMcpCommand")}
                  value={draft.command}
                  onChange={(event) => patch("command", event.target.value)}
                  placeholder={translate("manageMcpCommandExample")}
                />
                <small>{translate("manageMcpCommandHint")}</small>
              </label>
              <label className="config-full-width">
                <span>{translate("manageMcpArguments")}</span>
                <textarea
                  aria-label={translate("manageMcpArguments")}
                  rows={3}
                  disabled={draft.clearArgs}
                  value={draft.args}
                  onChange={(event) => patch("args", event.target.value)}
                  placeholder={
                    original?.argsCount
                      ? translate("manageMcpKeepSavedArgs", { 0: original.argsCount })
                      : translate("manageMcpArgumentsExample")
                  }
                  autoComplete="off"
                  spellCheck={false}
                />
                <small>{translate("manageMcpArgumentsHint")}</small>
              </label>
              {!!original?.argsCount && (
                <label className="hub-mcp-check config-full-width">
                  <input
                    type="checkbox"
                    checked={draft.clearArgs}
                    onChange={(event) => patch("clearArgs", event.target.checked)}
                  />
                  <span>{translate("manageMcpClearArguments")}</span>
                </label>
              )}
            </>
          ) : (
            <label className="config-full-width">
              <span>{translate("manageMcpEndpoint")}</span>
              <input
                ref={urlRef}
                type="url"
                aria-label={translate("manageMcpEndpoint")}
                required
                value={draft.url}
                onChange={(event) => patch("url", event.target.value)}
                placeholder="https://example.com/mcp"
              />
              {original?.urlHasHiddenParts && <small>{translate("manageMcpHiddenUrlQuery")}</small>}
            </label>
          )}
        </div>
        {stdio ? (
          <KeyRows field="env" rows={draft.env} onChange={(rows) => patch("env", rows)} />
        ) : (
          <KeyRows
            field="headers"
            rows={draft.headers}
            onChange={(rows) => patch("headers", rows)}
          />
        )}
        <details className="hub-mcp-advanced">
          <summary>{translate("manageAdvancedSettings")}</summary>
          <div className="config-form-grid">
            {stdio ? (
              <label className="config-full-width">
                <span>{translate("manageMcpForwardEnv")}</span>
                <textarea
                  aria-label={translate("manageMcpForwardEnv")}
                  rows={2}
                  value={draft.envVars}
                  onChange={(event) => patch("envVars", event.target.value)}
                  placeholder={translate("manageMcpForwardEnvExample")}
                />
                <small>{translate("manageMcpForwardEnvHint")}</small>
              </label>
            ) : (
              <>
                <label>
                  <span>{translate("manageMcpBearerEnvironment")}</span>
                  <input
                    aria-label={translate("manageMcpBearerEnvironment")}
                    value={draft.bearerTokenEnvVar}
                    onChange={(event) => patch("bearerTokenEnvVar", event.target.value)}
                    placeholder={translate("manageMcpBearerExample")}
                    autoComplete="off"
                  />
                  <small>{translate("manageMcpBearerHint")}</small>
                </label>
                <label>
                  <span>{translate("manageMcpCredentialId")}</span>
                  <input
                    aria-label={translate("manageMcpCredentialId")}
                    value={draft.credentialRef}
                    onChange={(event) => patch("credentialRef", event.target.value)}
                    placeholder={translate("manageOptional")}
                    autoComplete="off"
                  />
                  <small>{translate("manageMcpCredentialPriority")}</small>
                </label>
              </>
            )}
          </div>
          {!stdio && (
            <KeyRows
              field="envHeaders"
              rows={draft.envHeaders}
              onChange={(rows) => patch("envHeaders", rows)}
              visibleValues
            />
          )}
          <label className="hub-mcp-check">
            <input
              type="checkbox"
              checked={draft.restrictTools}
              onChange={(event) => patch("restrictTools", event.target.checked)}
            />
            <span>{translate("manageMcpAllowedOnly")}</span>
          </label>
          <div className="config-form-grid">
            {draft.restrictTools && (
              <label className="config-full-width">
                <span>{translate("manageMcpAllowedTools")}</span>
                <textarea
                  rows={2}
                  value={draft.allowedTools}
                  onChange={(event) => patch("allowedTools", event.target.value)}
                  placeholder={translate("manageMcpAllowedToolsPlaceholder")}
                />
              </label>
            )}
            <label className="config-full-width">
              <span>{translate("manageMcpDisabledTools")}</span>
              <textarea
                rows={2}
                value={draft.disabledTools}
                onChange={(event) => patch("disabledTools", event.target.value)}
                placeholder={translate("manageMcpDisabledToolsPlaceholder")}
              />
            </label>
          </div>
        </details>
        <label className="hub-mcp-check">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => patch("enabled", event.target.checked)}
          />
          <span>{translate("manageMcpEnableForTasks")}</span>
        </label>
        {reuse && (
          <label className="hub-mcp-check hub-mcp-reuse">
            <input
              type="checkbox"
              required
              checked={draft.reuseStoredSecrets}
              onChange={(event) => patch("reuseStoredSecrets", event.target.checked)}
            />
            <span>{translate("manageMcpAuthorizeChangingEndpoint")}</span>
          </label>
        )}
        {error && (
          <p
            ref={errorRef}
            className="config-error config-message hub-mcp-operation-error"
            role="alert"
            tabIndex={0}
            aria-label={translate("manageMcpSaveFailed")}
          >
            {error}
          </p>
        )}
        <div className="config-form-actions">
          <button
            type="button"
            className="config-button config-button-quiet"
            onClick={() => onDone(focus.capture(formRef.current))}
          >
            {translate("cancel")}
          </button>
          <button type="submit" data-probe="true" className="config-button">
            {translate("manageSaveAndTest")}
          </button>
          <button type="submit" className="config-button config-button-primary">
            {translate("manageSaveConfiguration")}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function KeyRows({
  field,
  rows,
  onChange,
  visibleValues = false,
}: {
  field: McpKeyField;
  rows: McpKeyRow[];
  onChange: (rows: McpKeyRow[]) => void;
  visibleValues?: boolean;
}) {
  const { translate } = useWorkbenchLanguage();
  const title = translate(mcpKeyLabels[field]);
  const patch = (id: string, update: Partial<McpKeyRow>) =>
    onChange(rows.map((row) => (row.id === id ? { ...row, ...update } : row)));
  return (
    <div className="hub-mcp-keys">
      <div className="hub-mcp-key-heading">
        <h3>{title}</h3>
        <button
          className="config-text-button"
          type="button"
          onClick={() =>
            onChange([
              ...rows,
              { id: browserId(), name: "", value: "", stored: false, removed: false },
            ])
          }
        >
          {translate("manageMcpAddField", { 0: title })}
        </button>
      </div>
      {!rows.length && (
        <p className="config-help">
          {visibleValues ? translate("manageMcpEnvHeaderHint") : translate("manageOptionalBlank")}
        </p>
      )}
      {rows.map((row) => (
        <div className={`hub-mcp-key-row${row.removed ? " hub-mcp-key-removed" : ""}`} key={row.id}>
          <label>
            <span className="config-sr-only">{translate("manageMcpFieldName", { 0: title })}</span>
            <input
              aria-label={translate("manageMcpFieldName", { 0: title })}
              value={row.name}
              readOnly={row.stored}
              disabled={row.removed}
              onChange={(event) => patch(row.id, { name: event.target.value })}
              placeholder={
                field === "env"
                  ? translate("manageMcpEnvKeyExample")
                  : translate("manageMcpHeaderExample")
              }
              autoComplete="off"
            />
          </label>
          <label>
            <span className="config-sr-only">{translate("manageMcpFieldValue", { 0: title })}</span>
            <input
              aria-label={translate("manageMcpNamedFieldValue", {
                0: title,
                1: row.name || translate("manageNewEntry"),
              })}
              type={visibleValues ? "text" : "password"}
              value={row.value}
              disabled={row.removed}
              onChange={(event) => patch(row.id, { value: event.target.value })}
              placeholder={
                row.removed
                  ? translate("manageRemoveOnSave")
                  : visibleValues
                    ? translate("manageMcpRuntimeVariableName")
                    : row.stored
                      ? translate("manageKeepConfiguredValue")
                      : translate("manageEnterValue")
              }
              autoComplete={visibleValues ? "off" : "new-password"}
              spellCheck={false}
            />
          </label>
          <button
            className="config-button config-button-quiet"
            type="button"
            onClick={() =>
              row.stored
                ? patch(row.id, { removed: !row.removed })
                : onChange(rows.filter((item) => item.id !== row.id))
            }
          >
            {row.removed ? translate("manageUndoRemoval") : translate("manageRemove")}
          </button>
        </div>
      ))}
      {!!rows.length && !visibleValues && (
        <p className="config-help">{translate("manageMcpExistingValueHint")}</p>
      )}
    </div>
  );
}

function ProbeResult({ result }: { result: McpProbeResult }) {
  const { translate } = useWorkbenchLanguage();
  return (
    <div className={`hub-mcp-probe-result hub-mcp-probe-${result.status}`} role="status">
      <div className="hub-mcp-probe-summary">
        <strong>
          {result.status === "ok"
            ? translate("manageMcpProbeSucceeded")
            : result.status === "cancelled"
              ? translate("manageMcpProbeCancelled")
              : translate("manageMcpProbeFailed")}
        </strong>
        <span>
          {new Date(result.checkedAt).toLocaleTimeString(websiteLocale())} ·{" "}
          {result.durationMs < 1000
            ? `${result.durationMs} ms`
            : translate("manageDurationSeconds", { 0: (result.durationMs / 1000).toFixed(1) })}
        </span>
      </div>
      {result.error && <p>{result.error.message}</p>}
      {result.status === "ok" && (
        <>
          <p>
            {translate("manageMcpProbeSummary", {
              0: result.toolCount ?? 0,
              1: result.truncated ? translate("manageMcpTruncatedTools") : "",
            })}
          </p>
          {!!result.tools?.length && (
            <details>
              <summary>{translate("manageMcpViewTools")}</summary>
              <ul>
                {result.tools.map((tool, index) => (
                  <li key={`${tool.name}-${index}`}>
                    <div>
                      <code>{tool.name}</code>
                      {!tool.allowed && (
                        <span className="config-badge">
                          {translate("manageMcpDisabledByPolicy")}
                        </span>
                      )}
                    </div>
                    {tool.description && <p>{tool.description}</p>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
