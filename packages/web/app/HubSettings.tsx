import {
  currentWorkbenchText,
  useWorkbenchLanguage,
  type WorkbenchMessage,
  type WorkbenchText,
} from "./workbench-i18n.js";
import { websiteLocale } from "./website-language.js";
import React from "react";
import { ApiError } from "./auth.js";
import { HubSkills } from "./HubSkills.js";
import { HubMcp } from "./HubMcp.js";
import { ModelChoicePicker, type ModelChoice } from "./ModelChoicePicker.js";
import {
  connectionDraft,
  configurationErrorMessage,
  readConfiguration,
  saveConnection,
  changedDefaults,
  saveDefaults,
  connectionModelLabel,
  deleteConnection,
  probeConnection,
  type ModelProbeResult,
  type ConnectionDraft,
  type HubConfiguration,
  type HubConnection,
} from "./configuration.js";
import "./hub-settings.css";

import type { WorkspaceSettingsSection } from "./website-routes.js";
import { ThemeToggle } from "./ThemeToggle.js";
export type HubSettingsSection = WorkspaceSettingsSection;

interface Props {
  host?: "hub" | "desktop";
  section: HubSettingsSection;
  onSectionChange?: (section: HubSettingsSection) => void;
  /** Execution traces live under settings rather than the first-level sidebar. */
  onOpenActivity?: () => void;
  /** Link connections are reached from settings too; they are not a sidebar destination. */
  onOpenLinks?: () => void;
  onAuthLost: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onConfigurationChange?: () => void;
  configurationVersion?: number;
}

type Save = (
  label: WorkbenchMessage,
  operation: (signal: AbortSignal) => Promise<HubConfiguration>,
  feedback?: { error: (message: string) => void; saved: (message: string) => void },
) => Promise<boolean>;

interface ModelFocusRequest {
  source: HTMLElement;
  cancelled: boolean;
}
type ModelFeedback = { kind: "error" | "success"; message: string };

/** A Models action can recover native disabled-control focus, never a later user handoff. */
function useModelActionFocus() {
  const live = React.useRef(false);
  const current = React.useRef<ModelFocusRequest | null>(null);
  React.useLayoutEffect(() => {
    live.current = true;
    const outside = (target: EventTarget | null) => {
      if (current.current && target instanceof Node && !current.current.source.contains(target))
        current.current.cancelled = true;
    };
    const pointer = (event: PointerEvent) => outside(event.target);
    const focus = (event: FocusEvent) => {
      if (event.target !== document.body) outside(event.target);
    };
    const focusOut = (event: FocusEvent) => {
      if (event.relatedTarget && event.relatedTarget !== document.body)
        outside(event.relatedTarget);
    };
    const blur = () => {
      if (current.current) current.current.cancelled = true;
    };
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", focusOut, true);
    window.addEventListener("blur", blur);
    return () => {
      live.current = false;
      current.current = null;
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", focusOut, true);
      window.removeEventListener("blur", blur);
    };
  }, []);
  return {
    isLive: () => live.current,
    capture: (source: Element | null = document.activeElement) => {
      const request =
        source instanceof HTMLElement && source !== document.body
          ? { source, cancelled: false }
          : null;
      current.current = request;
      return request;
    },
    apply: (request: ModelFocusRequest | null, action: () => void) => {
      if (!request || !live.current || current.current !== request) return;
      current.current = null;
      const focused = document.activeElement;
      if (
        request.cancelled ||
        (focused && focused !== document.body && focused !== request.source && focused.isConnected)
      )
        return;
      action();
    },
  };
}

function settingsSectionCopy(section: HubSettingsSection, translate: WorkbenchText) {
  const copy = {
    appearance: {
      title: translate("appearance"),
      description: translate("manageAppearanceDescription"),
    },
    shortcuts: {
      title: translate("shortcuts"),
      description: translate("manageShortcutsDescription"),
    },
    overview: {
      title: translate("settings"),
      description: translate("manageWorkspaceSettingsDescription"),
    },
    models: {
      title: translate("manageModelsAndConnections"),
      description: translate("manageModelSettingsDescription"),
    },
    skills: {
      title: "Skills",
      description: translate("manageSkillsSettingsDescription"),
    },
    mcp: {
      title: translate("manageMcpTools"),
      description: translate("manageMcpSettingsDescription"),
    },
  };
  return copy[section];
}

/** Browser shell over the same server-side settings and Skill discovery used by the worker. */
export function HubSettings(props: Props) {
  const { translate } = useWorkbenchLanguage();
  if (props.section === "appearance" || props.section === "shortcuts") {
    const copy = settingsSectionCopy(props.section, translate);
    return (
      <section className="hub-settings" aria-labelledby="local-settings-title">
        <div className="hub-settings-heading">
          <div>
            <h1 id="local-settings-title">{copy.title}</h1>
            <p>{copy.description}</p>
          </div>
        </div>
        {props.section === "appearance" ? (
          <ThemeToggle className="workbench-appearance-options" />
        ) : (
          <dl className="workbench-shortcut-list">
            {[
              [translate("commandPalette"), "⌘ / Ctrl + K"],
              [translate("searchConversations"), "⌘ / Ctrl + P"],
              [translate("manageShortcutToggleSidebar"), "⌘ / Ctrl + B"],
              [translate("manageShortcutSelectConversation"), "⌘ / Ctrl + 1–9"],
              [translate("manageShortcutInputHistory"), "↑ / ↓"],
              [translate("manageClosePanel"), "Esc"],
            ].map(([name, key]) => (
              <div key={key}>
                <dt>{name}</dt>
                <dd>
                  <kbd>{key}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    );
  }
  if (props.section === "skills")
    return (
      <HubSkills
        onAuthLost={props.onAuthLost}
        onDirtyChange={props.onDirtyChange}
        onChanged={props.onConfigurationChange}
        configurationVersion={props.configurationVersion}
      />
    );
  return <ConfigurationSettings {...props} />;
}

function ConfigurationSettings({
  host = "hub",
  section,
  onSectionChange,
  onOpenActivity,
  onOpenLinks,
  onAuthLost,
  onDirtyChange,
  onConfigurationChange,
  configurationVersion = 0,
}: Props) {
  const { translate } = useWorkbenchLanguage();
  const [configuration, setConfiguration] = React.useState<HubConfiguration | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [busy, setBusy] = React.useState<WorkbenchMessage | null>(null);
  const [reload, setReload] = React.useState(0);
  const callbacks = React.useRef({ onAuthLost, onConfigurationChange });
  callbacks.current = { onAuthLost, onConfigurationChange };
  const mounted = React.useRef(false);
  const revision = React.useRef(0);
  const readController = React.useRef<AbortController | null>(null);
  const writeController = React.useRef<AbortController | null>(null);
  const refreshQueued = React.useRef(false);
  const previousVersion = React.useRef(configurationVersion);

  const report = React.useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) callbacks.current.onAuthLost();
    else setError(configurationErrorMessage(cause));
  }, []);

  React.useEffect(() => {
    if (configurationVersion === previousVersion.current) return;
    previousVersion.current = configurationVersion;
    if (writeController.current) refreshQueued.current = true;
    else setReload((value) => value + 1);
  }, [configurationVersion]);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      writeController.current?.abort();
    };
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    readController.current = controller;
    const currentRevision = ++revision.current;
    setLoading(true);
    setError("");
    void readConfiguration(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && currentRevision === revision.current) {
          setConfiguration(value);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted && currentRevision === revision.current) report(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted && currentRevision === revision.current) setLoading(false);
      });
    return () => controller.abort();
  }, [reload, report]);

  const save: Save = async (label, operation, feedback) => {
    // Fence in-flight refreshes so their old snapshot cannot replace a successful write.
    if (writeController.current) return false;
    readController.current?.abort();
    const currentRevision = ++revision.current;
    const controller = new AbortController();
    writeController.current = controller;
    setLoading(false);
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const value = await operation(controller.signal);
      if (!mounted.current || controller.signal.aborted || currentRevision !== revision.current) {
        return false;
      }
      setConfiguration(value);
      const message = value.restartRequired
        ? currentWorkbenchText("manageSettingsSavedRestart")
        : currentWorkbenchText("manageSettingsSavedNextRun");
      if (feedback) feedback.saved(message);
      else setNotice(message);
      callbacks.current.onConfigurationChange?.();
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) refreshQueued.current = true;
      if (mounted.current && !controller.signal.aborted) {
        if (feedback && !(cause instanceof ApiError && cause.status === 401))
          feedback.error(configurationErrorMessage(cause));
        else report(cause);
      }
      return false;
    } finally {
      if (writeController.current === controller) writeController.current = null;
      if (mounted.current && !controller.signal.aborted) {
        setBusy(null);
        if (refreshQueued.current) {
          refreshQueued.current = false;
          // Keep fields disabled continuously through the queued read. A
          // recovered control must not be disabled again on the next effect.
          setLoading(true);
          setReload((value) => value + 1);
        }
      }
    }
  };

  const copy = settingsSectionCopy(section, translate);
  return (
    <section className="hub-settings" aria-labelledby="hub-settings-title">
      <div className="hub-settings-heading">
        <div>
          <span className="hub-settings-eyebrow">
            {host === "desktop"
              ? translate("manageDesktopWorkspace")
              : translate("manageServerWorkspace")}
          </span>
          <h1 id="hub-settings-title">{copy.title}</h1>
          <p>{copy.description}</p>
        </div>
        <button
          className="config-button config-button-quiet"
          disabled={loading || busy !== null}
          onClick={() => {
            setNotice("");
            setReload((value) => value + 1);
          }}
        >
          {loading ? translate("manageReading") : translate("manageRefresh")}
        </button>
      </div>
      {error && (
        <div className="config-message config-error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="config-message config-success" role="status">
          {notice}
        </div>
      )}
      {busy && (
        <p className="config-loading" role="status">
          {translate("manageSaving", { name: translate(busy) })}
        </p>
      )}
      {!configuration && loading ? (
        <p className="config-loading" role="status">
          {translate("manageLoadingWorkspaceSettings")}
        </p>
      ) : null}
      {configuration && (
        <>
          {section === "overview" && (
            <Overview
              host={host}
              configuration={configuration}
              onSectionChange={onSectionChange}
              onOpenActivity={onOpenActivity}
              onOpenLinks={onOpenLinks}
            />
          )}
          {section === "models" && (
            <Models
              configuration={configuration}
              disabled={busy !== null || loading}
              saving={busy !== null}
              save={save}
              onDirtyChange={onDirtyChange}
              onAuthLost={onAuthLost}
            />
          )}
          {section === "mcp" && (
            <HubMcp
              onAuthLost={onAuthLost}
              onDirtyChange={onDirtyChange}
              onConfigurationChange={onConfigurationChange}
              configurationVersion={configurationVersion}
            />
          )}
          <p className="config-scope-note">{translate("manageSharedWorkspaceConfiguration")}</p>
        </>
      )}
    </section>
  );
}

function Overview({
  host,
  configuration,
  onSectionChange,
  onOpenActivity,
  onOpenLinks,
}: {
  host: "hub" | "desktop";
  configuration: HubConfiguration;
  onSectionChange?: Props["onSectionChange"];
  onOpenActivity?: Props["onOpenActivity"];
  onOpenLinks?: Props["onOpenLinks"];
}) {
  const { translate } = useWorkbenchLanguage();
  const current = configuration.connections.find((item) => item.id === configuration.defaults.text);
  const enabledSkills = configuration.skills.filter((skill) => skill.enabled).length;
  const select = (section: HubSettingsSection) =>
    onSectionChange ? () => onSectionChange(section) : undefined;
  const rows: { key: string; title: string; summary: string; icon: string; open?: () => void }[] = [
    {
      key: "appearance",
      open: select("appearance"),
      title: translate("appearance"),
      summary: translate("manageThemeChoicesDescription"),
      icon: "◐",
    },
    {
      key: "shortcuts",
      open: select("shortcuts"),
      title: translate("shortcuts"),
      summary: translate("manageShortcutSettingsSummary"),
      icon: "⌨",
    },
    {
      key: "models",
      open: select("models"),
      title: translate("manageModelsAndConnections"),
      summary: current
        ? [
            connectionModelLabel(configuration, current),
            configuration.catalog.find((item) => item.id === current.catalogId)?.displayName ??
              current.id,
          ].join(" · ")
        : translate("manageDefaultModelMissing"),
      icon: "◈",
    },
    {
      key: "skills",
      open: select("skills"),
      title: "Skills",
      summary: translate("manageSkillsOverviewCount", {
        0: configuration.skills.length,
        1: enabledSkills,
      }),
      icon: "✧",
    },
    {
      key: "mcp",
      open: select("mcp"),
      title: translate("manageMcpTools"),
      summary: translate("manageConfiguredMcpCount", { 0: configuration.mcpServers.length }),
      icon: "⌘",
    },
    ...(onOpenLinks
      ? [
          {
            key: "links",
            open: onOpenLinks,
            title: translate("manageLinkConnections"),
            summary: translate("manageLinkOverviewDescription"),
            icon: "∞",
          },
        ]
      : []),
    {
      key: "activity",
      open: onOpenActivity,
      title: translate("executionTraces"),
      summary: translate("manageExecutionTracesDescription"),
      icon: "◷",
    },
  ];
  return (
    <>
      <div className="config-workspace-card">
        <span className="config-workspace-icon" aria-hidden="true">
          ▱
        </span>
        <div>
          <strong>{translate("manageCurrentWorkspace")}</strong>
          <code>{configuration.workspace.path}</code>
          <p>
            {host === "desktop"
              ? translate("manageDesktopExecutionDetails")
              : translate("manageServerExecutionDetails")}
          </p>
        </div>
        <span className="config-badge">
          {host === "desktop"
            ? translate("manageDesktopWorkspace")
            : translate("manageServerWorkspace")}
        </span>
      </div>
      <h2 className="config-section-title">{translate("manageWorkspaceConfiguration")}</h2>
      <div className="config-card config-overview-list">
        {rows.map((row) => {
          const content = (
            <>
              <span className="config-row-icon" aria-hidden="true">
                {row.icon}
              </span>
              <span className="config-row-copy">
                <strong>{row.title}</strong>
                <span>{row.summary}</span>
              </span>
              {row.open && (
                <span className="config-chevron" aria-hidden="true">
                  ›
                </span>
              )}
            </>
          );
          return row.open ? (
            <button className="config-overview-row" key={row.key} onClick={row.open}>
              {content}
            </button>
          ) : (
            <div className="config-overview-row" key={row.key}>
              {content}
            </div>
          );
        })}
      </div>
      <div className="config-explanation">
        <h2>{translate("manageWorkspaceAndExecution")}</h2>
        <p>
          {host === "desktop"
            ? translate("manageDesktopSharedConfiguration")
            : translate("manageServerSharedConfiguration")}
        </p>
        <p>
          {host === "desktop"
            ? translate("manageDesktopProjectSettings")
            : translate("manageServerProjectSettings")}
        </p>
      </div>
    </>
  );
}

function Models({
  configuration,
  disabled,
  saving,
  save,
  onDirtyChange,
  onAuthLost,
}: {
  configuration: HubConfiguration;
  disabled: boolean;
  saving: boolean;
  save: Save;
  onDirtyChange?: (dirty: boolean) => void;
  onAuthLost: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const [editing, setEditing] = React.useState<HubConnection | "__new__" | null>(null);
  const [removing, setRemoving] = React.useState<HubConnection | null>(null);
  const [replacement, setReplacement] = React.useState("");
  const [editorDirty, setEditorDirty] = React.useState(false);
  const [defaultsDirty, setDefaultsDirty] = React.useState(false);
  const [probing, setProbing] = React.useState<string | null>(null);
  const [results, setResults] = React.useState<Record<string, ModelProbeResult | string>>({});
  const probe = React.useRef<AbortController | null>(null);
  const editorOpener = React.useRef<HTMLButtonElement | null>(null);
  const addButton = React.useRef<HTMLButtonElement>(null);
  const connectionsHeading = React.useRef<HTMLHeadingElement>(null);
  const removalOpener = React.useRef<HTMLButtonElement | null>(null);
  const removalCancel = React.useRef<HTMLButtonElement>(null);
  const removalConfirm = React.useRef<HTMLButtonElement>(null);
  const replacementSelect = React.useRef<HTMLSelectElement>(null);
  const removalMessage = React.useRef<HTMLDivElement>(null);
  const removalPending = React.useRef(false);
  const removalFocus = useModelActionFocus();
  const removalTitleId = React.useId();
  const [removalFeedback, setRemovalFeedback] = React.useState<ModelFeedback | null>(null);
  const [removalFinished, setRemovalFinished] = React.useState<{
    request: ModelFocusRequest | null;
    kind: "open" | "close" | "failed";
  } | null>(null);
  const restoreEditorFocus = React.useRef<HTMLElement | null>(null);
  const connections = configuration.connections.filter((item) => item.tag === "text");
  const otherCount = configuration.connections.length - connections.length;
  const blocked = disabled || !!probing;
  React.useLayoutEffect(() => {
    if (!removalFinished || blocked || (removalFinished.kind === "close" && removing)) return;
    // A queued read may remove the card before the existing cleanup clears
    // `removing`. Keep its focus request until the stable receipt is mounted.
    if (removing && !configuration.connections.some((item) => item.id === removing.id)) return;
    setRemovalFinished(null);
    removalFocus.apply(removalFinished.request, () => {
      const target =
        removalFinished.kind === "open"
          ? (replacementSelect.current ?? removalCancel.current)
          : removalFinished.kind === "failed" && removing
            ? removalConfirm.current && !removalConfirm.current.disabled
              ? removalConfirm.current
              : removalCancel.current
            : removalOpener.current?.isConnected && !removalOpener.current.disabled
              ? removalOpener.current
              : connectionsHeading.current;
      target?.focus();
      removalMessage.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }, [blocked, configuration.connections, removalFinished, removing]);
  React.useLayoutEffect(() => {
    const source = restoreEditorFocus.current;
    if (editing !== null || !source) return;
    restoreEditorFocus.current = null;
    if (document.activeElement !== document.body && document.activeElement !== source) return;
    const opener = editorOpener.current;
    const target =
      opener?.isConnected && !opener.disabled
        ? opener
        : addButton.current && !addButton.current.disabled
          ? addButton.current
          : connectionsHeading.current;
    target?.focus();
  }, [editing]);
  const openEditor = (connection: HubConnection | "__new__", opener: HTMLButtonElement) => {
    editorOpener.current = opener;
    restoreEditorFocus.current = null;
    setEditing(connection);
  };
  const closeEditor = (owned: boolean) => {
    restoreEditorFocus.current =
      owned && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setEditing(null);
  };
  React.useEffect(() => {
    if (removing && !configuration.connections.some((item) => item.id === removing.id))
      setRemoving(null);
  }, [configuration.connections, removing]);
  React.useEffect(() => () => probe.current?.abort(), []);
  const previousConnections = React.useRef(new Map<string, string>());
  React.useEffect(() => {
    const next = new Map(
      configuration.connections.map((item) => [item.id, item.revision ?? JSON.stringify(item)]),
    );
    const changed = new Set(
      [...previousConnections.current]
        .filter(([id, revision]) => next.get(id) !== revision)
        .map(([id]) => id),
    );
    previousConnections.current = next;
    if (probing && changed.has(probing)) probe.current?.abort();
    if (changed.size)
      setResults((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => !changed.has(id))),
      );
  }, [configuration, probing]);

  React.useEffect(() => {
    onDirtyChange?.(editorDirty || defaultsDirty || saving || !!probing);
    return () => onDirtyChange?.(false);
  }, [editorDirty, defaultsDirty, saving, probing, onDirtyChange]);
  const test = async (connection: HubConnection) => {
    if (probe.current) return;
    const controller = new AbortController();
    probe.current = controller;
    setProbing(connection.id);
    setResults((current) => ({
      ...current,
      [connection.id]: translate("manageSendingTestRequest"),
    }));
    try {
      const result = await probeConnection(connection.id, controller.signal);
      if (!controller.signal.aborted)
        setResults((current) => ({ ...current, [connection.id]: result }));
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof ApiError && cause.status === 401) onAuthLost();
        else
          setResults((current) => ({
            ...current,
            [connection.id]: configurationErrorMessage(cause),
          }));
      }
    } finally {
      if (probe.current === controller) {
        probe.current = null;
        setProbing(null);
      }
    }
  };
  return (
    <>
      <DefaultModels
        configuration={configuration}
        disabled={blocked}
        save={save}
        onDirtyChange={setDefaultsDirty}
      />
      <div className="config-section-heading">
        <h2 ref={connectionsHeading} tabIndex={-1}>
          {translate("manageTextModelConnections")}
          <span className="config-count">{connections.length}</span>
        </h2>
        <button
          ref={addButton}
          className="config-button"
          disabled={
            blocked || editing !== null || removing !== null || !configuration.catalog.length
          }
          onClick={(event) => openEditor("__new__", event.currentTarget)}
        >
          <span aria-hidden="true">＋</span>
          {translate("manageAddConnection")}
        </button>
      </div>
      {!removing && removalFeedback && (
        <div
          ref={removalMessage}
          className={`config-message config-action-feedback config-${removalFeedback.kind}`}
          role={removalFeedback.kind === "error" ? "alert" : "status"}
          aria-label={
            removalFeedback.kind === "success" ? translate("manageRemoveModelFeedback") : undefined
          }
          tabIndex={0}
        >
          {removalFeedback.message}
        </div>
      )}
      {editing !== null && (
        <div className="config-card config-editor-card">
          <h3>
            {editing === "__new__"
              ? translate("manageAddModelConnection")
              : translate("manageEditNamed", { 0: editing.id })}
          </h3>
          <ConnectionEditor
            key={editing === "__new__" ? "new" : editing.id}
            connection={editing === "__new__" ? undefined : editing}
            configuration={configuration}
            disabled={blocked}
            save={save}
            onDone={closeEditor}
            onDirtyChange={setEditorDirty}
          />
        </div>
      )}
      {!connections.length && editing !== "__new__" && (
        <Empty
          title={translate("manageNoTextModelConnections")}
          description={translate("manageConfigureFirstModel")}
        />
      )}
      <div className="config-connection-list">
        {connections.map((connection) => {
          const provider = configuration.catalog.find((item) => item.id === connection.catalogId);
          const isRemoving = removing?.id === connection.id;
          const removalChanged = isRemoving && removing?.revision !== connection.revision;
          const replacementNeeded =
            configuration.defaults.text === connection.id && connections.length > 1;
          const probeResult = results[connection.id];
          return (
            <article className="config-card config-connection-card" key={connection.id}>
              <div className="config-connection-head">
                <span className="config-model-icon" aria-hidden="true">
                  ◈
                </span>
                <div className="config-row-copy">
                  <strong>{connection.id}</strong>
                  <span>{provider?.displayName ?? connection.catalogId}</span>
                </div>
                {configuration.defaults.text === connection.id && (
                  <span className="config-badge config-badge-accent">
                    {translate("manageDefaultBadge")}
                  </span>
                )}
                <button
                  className="config-button config-button-quiet"
                  disabled={blocked || editing !== null || removing !== null}
                  onClick={(event) => openEditor(connection, event.currentTarget)}
                >
                  {translate("manageEdit")}
                </button>
              </div>
              <dl className="config-connection-facts">
                <div>
                  <dt>{translate("manageModel")}</dt>
                  <dd>{connection.model || translate("manageNotEntered")}</dd>
                </div>
                <div>
                  <dt>{translate("manageProviderUrl")}</dt>
                  <dd>
                    {connection.baseUrl ||
                      provider?.defaultBaseUrl ||
                      translate("manageDefaultProviderUrl")}
                  </dd>
                </div>
                <div>
                  <dt>API Key</dt>
                  <dd>
                    {connection.hasApiKey
                      ? translate("manageSecretConfigured")
                      : connection.needsKey
                        ? translate("manageNotConfigured")
                        : translate("manageNoApiKeyRequired")}
                  </dd>
                </div>
              </dl>
              <div className="config-model-actions">
                {probing === connection.id ? (
                  <button
                    className="config-button"
                    onClick={() => {
                      probe.current?.abort();
                      setResults((current) => ({
                        ...current,
                        [connection.id]: translate("manageModelProbeCancelled"),
                      }));
                    }}
                  >
                    {translate("manageCancelTest")}
                  </button>
                ) : (
                  <button
                    className="config-button"
                    disabled={blocked || editing !== null || removing !== null}
                    onClick={() => void test(connection)}
                  >
                    {translate("manageTestConnection")}
                  </button>
                )}
                <span className="config-help">{translate("manageModelTestMayCharge")}</span>
                <button
                  className="config-button config-button-quiet config-remove-connection"
                  disabled={blocked || editing !== null || removing !== null}
                  onClick={(event) => {
                    removalOpener.current = event.currentTarget;
                    const request = removalFocus.capture(event.currentTarget);
                    setRemoving(connection);
                    setReplacement("");
                    setRemovalFeedback(null);
                    setRemovalFinished({ request, kind: "open" });
                  }}
                >
                  {translate("manageDelete")}
                </button>
              </div>
              {probeResult && (
                <div
                  className={`config-probe-result ${typeof probeResult !== "string" && probeResult.ok ? "is-success" : ""}`}
                  role="status"
                >
                  <span>{typeof probeResult === "string" ? probeResult : probeResult.message}</span>
                  {typeof probeResult !== "string" && (
                    <small>
                      {translate("manageModelProbeTime", {
                        0: Math.max(0.01, probeResult.latencyMs / 1000).toFixed(2),
                        1: new Date(probeResult.checkedAt).toLocaleTimeString(websiteLocale()),
                      })}
                    </small>
                  )}
                </div>
              )}
              {isRemoving && (
                <div
                  className="config-remove-confirm"
                  role="group"
                  aria-labelledby={removalTitleId}
                >
                  <h3 id={removalTitleId}>
                    {translate("manageDeleteConnection")}
                    {connection.id}？
                  </h3>
                  <p>{translate("manageDeleteModelExplanation")}</p>
                  {connections.length === 1 && <p>{translate("manageDeleteLastTextModel")}</p>}
                  {replacementNeeded && (
                    <label>
                      <span>{translate("manageReplacementDefaultModel")}</span>
                      <select
                        ref={replacementSelect}
                        aria-label={translate("manageReplacementDefaultModel")}
                        value={replacement}
                        onChange={(event) => setReplacement(event.target.value)}
                        disabled={blocked}
                      >
                        <option value="">{translate("manageChooseDifferentConnection")}</option>
                        {connections
                          .filter((item) => item.id !== connection.id)
                          .map((item) => (
                            <option value={item.id} key={item.id}>
                              {connectionModelLabel(configuration, item)} · {item.id}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  <div className="config-form-actions">
                    <button
                      ref={removalCancel}
                      className="config-button"
                      disabled={blocked}
                      onClick={(event) => {
                        if (blocked || removalPending.current) return;
                        const request = removalFocus.capture(event.currentTarget);
                        setRemoving(null);
                        setRemovalFeedback(null);
                        setRemovalFinished({ request, kind: "close" });
                      }}
                    >
                      {translate("manageCancelDelete")}
                    </button>
                    <button
                      ref={removalConfirm}
                      className="config-button config-button-danger"
                      disabled={blocked || removalChanged || (replacementNeeded && !replacement)}
                      onClick={async (event) => {
                        if (
                          blocked ||
                          removalPending.current ||
                          removalChanged ||
                          (replacementNeeded && !replacement)
                        )
                          return;
                        removalPending.current = true;
                        const request = removalFocus.capture(event.currentTarget);
                        setRemovalFeedback(null);
                        let reported = false;
                        const ok = await save(
                          "manageDeleteConnection",
                          (signal) =>
                            deleteConnection(
                              connection.id,
                              replacement || undefined,
                              signal,
                              removing?.revision,
                            ),
                          {
                            error: (message) => {
                              reported = true;
                              if (removalFocus.isLive())
                                setRemovalFeedback({ kind: "error", message });
                            },
                            saved: (message) => {
                              if (removalFocus.isLive())
                                setRemovalFeedback({ kind: "success", message });
                            },
                          },
                        );
                        removalPending.current = false;
                        if (!removalFocus.isLive()) return;
                        if (ok) setRemoving(null);
                        if (ok || reported)
                          setRemovalFinished({ request, kind: ok ? "close" : "failed" });
                      }}
                    >
                      {translate("manageConfirmDeleteConnection")}
                    </button>
                  </div>
                  {(removalChanged || removalFeedback?.kind === "error") && (
                    <div
                      ref={removalMessage}
                      className="config-message config-error config-action-feedback"
                      role="alert"
                      tabIndex={0}
                    >
                      {removalChanged && translate("manageDeleteConnectionChanged")}
                      {removalChanged && removalFeedback?.kind === "error" ? "\n" : null}
                      {removalFeedback?.kind === "error" && removalFeedback.message}
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
      {otherCount > 0 && (
        <p className="config-help">{translate("manageOtherModelConnections", { 0: otherCount })}</p>
      )}
    </>
  );
}

function DefaultModels({
  configuration,
  disabled,
  save,
  onDirtyChange,
}: {
  configuration: HubConfiguration;
  disabled: boolean;
  save: Save;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const [text, setText] = React.useState(configuration.defaults.text ?? "");
  const [auxText, setAuxText] = React.useState(configuration.defaults.auxText ?? "");
  const [feedback, setFeedback] = React.useState<ModelFeedback | null>(null);
  const [finished, setFinished] = React.useState<{
    request: ModelFocusRequest | null;
  } | null>(null);
  const pending = React.useRef(false);
  const saveButton = React.useRef<HTMLButtonElement>(null);
  const conversationSelect = React.useRef<HTMLButtonElement>(null);
  const feedbackMessage = React.useRef<HTMLDivElement>(null);
  const focus = useModelActionFocus();
  React.useLayoutEffect(() => {
    if (disabled || !finished) return;
    setFinished(null);
    focus.apply(finished.request, () => {
      const target =
        saveButton.current && !saveButton.current.disabled
          ? saveButton.current
          : (feedbackMessage.current ?? conversationSelect.current);
      target?.focus();
      feedbackMessage.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }, [disabled, finished]);
  const previousDefaults = React.useRef(configuration.defaults);
  React.useEffect(() => {
    const previous = previousDefaults.current;
    previousDefaults.current = configuration.defaults;
    // An external refresh updates saved values without discarding edits made in this form.
    setText((value) =>
      value === (previous.text ?? "") ? (configuration.defaults.text ?? "") : value,
    );
    setAuxText((value) =>
      value === (previous.auxText ?? "") ? (configuration.defaults.auxText ?? "") : value,
    );
  }, [configuration.defaults]);
  const connections = configuration.connections.filter((item) => item.tag === "text");
  const modelChoices = (current: string, auxiliary = false): ModelChoice[] => [
    {
      value: "",
      label: auxiliary
        ? translate("manageUseConversationModel")
        : translate("manageChooseModelConnection"),
      disabled: !auxiliary,
    },
    ...(current && !connections.some((item) => item.id === current)
      ? [
          {
            value: current,
            label: translate("manageConnectionUnavailable", { 0: current }),
            disabled: true,
          },
        ]
      : []),
    ...connections.map((item) => ({
      value: item.id,
      label: `${connectionModelLabel(configuration, item)} · ${item.id}`,
    })),
  ];
  const changed =
    text !== (configuration.defaults.text ?? "") ||
    auxText !== (configuration.defaults.auxText ?? "");
  React.useEffect(() => {
    onDirtyChange(changed);
    return () => onDirtyChange(false);
  }, [changed, onDirtyChange]);
  return (
    <form
      className="config-card config-defaults"
      onSubmit={async (event) => {
        event.preventDefault();
        if (pending.current || disabled || !connections.length || !changed || !text) return;
        pending.current = true;
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        const request = focus.capture(submitter ?? document.activeElement);
        setFeedback(null);
        let reported = false;
        const ok = await save(
          "manageDefaultModels",
          (signal) => saveDefaults(changedDefaults(configuration.defaults, text, auxText), signal),
          {
            error: (message) => {
              reported = true;
              if (focus.isLive()) setFeedback({ kind: "error", message });
            },
            saved: (message) => {
              if (focus.isLive()) setFeedback({ kind: "success", message });
            },
          },
        );
        pending.current = false;
        if (focus.isLive() && (ok || reported)) setFinished({ request });
      }}
    >
      <fieldset disabled={disabled || !connections.length}>
        <legend>{translate("manageDefaultModels")}</legend>
        <div className="config-form-grid">
          <div className="config-model-field">
            <span>{translate("manageConversationModel")}</span>
            <ModelChoicePicker
              triggerRef={conversationSelect}
              label={translate("manageDefaultConversationModel")}
              value={text}
              choices={modelChoices(text)}
              disabled={disabled || !connections.length}
              onChange={(value) => {
                setText(value);
                setFeedback(null);
              }}
            />
          </div>
          <div className="config-model-field">
            <span>{translate("manageAuxiliaryModel")}</span>
            <ModelChoicePicker
              label={translate("manageDefaultAuxiliaryModel")}
              value={auxText}
              choices={modelChoices(auxText, true)}
              disabled={disabled || !connections.length}
              onChange={(value) => {
                setAuxText(value);
                setFeedback(null);
              }}
            />
          </div>
        </div>
        <div className="config-form-footer">
          <p className="config-help">{translate("manageAuxiliaryModelPurpose")}</p>
          <button
            ref={saveButton}
            className="config-button"
            disabled={!changed || !text}
            type="submit"
          >
            {translate("manageSaveDefaultModels")}
          </button>
        </div>
        {feedback && (
          <div
            ref={feedbackMessage}
            className={`config-message config-action-feedback config-${feedback.kind}`}
            role={feedback.kind === "error" ? "alert" : "status"}
            aria-label={
              feedback.kind === "success" ? translate("manageDefaultModelsSaveFeedback") : undefined
            }
            tabIndex={0}
          >
            {feedback.message}
          </div>
        )}
      </fieldset>
    </form>
  );
}

function ConnectionEditor({
  connection,
  configuration,
  disabled,
  save,
  onDone,
  onDirtyChange,
}: {
  connection?: HubConnection;
  configuration: HubConfiguration;
  disabled: boolean;
  save: Save;
  onDone: (restoreFocus: boolean) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const formRef = React.useRef<HTMLFormElement>(null);
  const nameRef = React.useRef<HTMLInputElement>(null);
  const modelRef = React.useRef<HTMLInputElement>(null);
  const live = React.useRef(false);
  const pendingFocus = React.useRef<{ cancelled: boolean; source: Element | null } | null>(null);
  const [finished, setFinished] = React.useState<{
    owner: { cancelled: boolean; source: Element | null };
    ok: boolean;
  } | null>(null);
  React.useLayoutEffect(() => {
    live.current = true;
    (nameRef.current?.readOnly ? modelRef.current : nameRef.current)?.focus();
    const relinquish = (event: Event) => {
      if (pendingFocus.current && !formRef.current?.contains(event.target as Node)) {
        pendingFocus.current.cancelled = true;
      }
    };
    const blur = () => {
      if (pendingFocus.current) pendingFocus.current.cancelled = true;
    };
    document.addEventListener("pointerdown", relinquish, true);
    document.addEventListener("focusin", relinquish, true);
    window.addEventListener("blur", blur);
    return () => {
      live.current = false;
      pendingFocus.current = null;
      document.removeEventListener("pointerdown", relinquish, true);
      document.removeEventListener("focusin", relinquish, true);
      window.removeEventListener("blur", blur);
    };
  }, []);
  React.useLayoutEffect(() => {
    if (disabled || !finished) return;
    setFinished(null);
    if (pendingFocus.current !== finished.owner) return;
    pendingFocus.current = null;
    const active = document.activeElement;
    const owned =
      !finished.owner.cancelled &&
      (active === document.body ||
        active === finished.owner.source ||
        !!formRef.current?.contains(active));
    if (finished.ok) onDone(owned);
    else if (owned) (connection ? modelRef.current : nameRef.current)?.focus();
  }, [connection, disabled, finished, onDone]);
  const [draft, setDraft] = React.useState<ConnectionDraft>(() => {
    const value = connectionDraft(connection);
    if (!connection) value.catalogId = configuration.catalog[0]?.id ?? "";
    return value;
  });
  const initialDraft = React.useRef(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initialDraft.current);
  const [discardAsked, setDiscardAsked] = React.useState(false);
  const continueButton = React.useRef<HTMLButtonElement>(null);
  const continueSource = React.useRef<HTMLElement | null>(null);
  React.useLayoutEffect(() => {
    if (discardAsked) {
      if (formRef.current?.contains(document.activeElement)) continueButton.current?.focus();
      return;
    }
    const source = continueSource.current;
    continueSource.current = null;
    if (source && (document.activeElement === document.body || document.activeElement === source)) {
      (nameRef.current?.readOnly ? modelRef.current : nameRef.current)?.focus();
    }
  }, [discardAsked]);
  const latest = connection
    ? configuration.connections.find((item) => item.id === connection.id)
    : undefined;
  const outdated = !!connection && (!latest || draft.expectedRevision !== latest.revision);
  React.useEffect(() => {
    if (!dirty && latest && draft.expectedRevision !== latest.revision) {
      const next = connectionDraft(latest);
      initialDraft.current = next;
      setDraft(next);
    }
  }, [dirty, latest, draft.expectedRevision]);
  const loadLatest = () => {
    if (!latest) return;
    const next = connectionDraft(latest);
    initialDraft.current = next;
    setDraft(next);
    setDiscardAsked(false);
  };
  React.useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  const provider = configuration.catalog.find((item) => item.id === draft.catalogId);
  const preset = provider?.modelPresets?.find((item) => item.value === draft.model);
  const duplicateId =
    !connection && configuration.connections.some((item) => item.id === draft.id.trim());
  const patch = (field: keyof ConnectionDraft, value: string) =>
    setDraft((current) => ({
      ...current,
      [field]: value,
      ...(["model", "catalogId"].includes(field) ? { paramValues: undefined } : {}),
    }));
  const parameterConnection = latest?.revision === draft.expectedRevision ? latest : connection;
  const parameterValue = (name: string) => {
    if (draft.paramValues && name in draft.paramValues) return draft.paramValues[name];
    return parameterConnection?.model === draft.model
      ? parameterConnection.paramValues?.[name]
      : undefined;
  };
  const patchParameter = (name: string, value: string | number | boolean | null) =>
    setDraft((current) => ({
      ...current,
      paramValues: { ...current.paramValues, [name]: value },
    }));
  return (
    <form
      ref={formRef}
      className="config-connection-editor"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || outdated || pendingFocus.current) return;
        const owner = { cancelled: false, source: document.activeElement };
        pendingFocus.current = owner;
        const ok = await save("manageModelConnection", (signal) => saveConnection(draft, signal));
        if (live.current) setFinished({ owner, ok });
      }}
    >
      <fieldset disabled={disabled}>
        <legend className="config-sr-only">
          {connection
            ? translate("manageEditNamed", { 0: connection.id })
            : translate("manageNewModelConnection")}
        </legend>
        {outdated && (
          <div className="config-remove-confirm" role="alert">
            <p>
              {latest
                ? translate("manageConnectionEditedElsewhere")
                : translate("manageConnectionDeletedElsewhere")}
            </p>
            {latest && (
              <button className="config-button" type="button" onClick={loadLatest}>
                {translate("manageLoadLatestDiscardDraft")}
              </button>
            )}
          </div>
        )}
        <div className="config-form-grid">
          <label>
            <span>{translate("manageConnectionName")}</span>
            <input
              ref={nameRef}
              required
              maxLength={120}
              value={draft.id}
              readOnly={!!connection}
              onChange={(event) => patch("id", event.target.value)}
              placeholder={translate("manageConnectionNameExample")}
              autoComplete="off"
            />
          </label>
          <label>
            <span>{translate("manageProvider")}</span>
            <select
              required
              disabled={!!connection}
              aria-label={translate("manageProvider")}
              value={draft.catalogId}
              onChange={(event) => patch("catalogId", event.target.value)}
            >
              {connection && !provider && (
                <option value={draft.catalogId}>{draft.catalogId}</option>
              )}
              {configuration.catalog.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.displayName}
                </option>
              ))}
            </select>
          </label>
          <label className="config-full-width">
            <span>{translate("manageModelName")}</span>
            <input
              ref={modelRef}
              required
              maxLength={240}
              value={draft.model}
              onChange={(event) => patch("model", event.target.value)}
              placeholder={translate("manageProviderModelId")}
              autoComplete="off"
            />
          </label>
          {!!provider?.modelPresets?.length && (
            <div className="config-full-width">
              <ModelChoicePicker
                label={translate("manageChooseProviderModel")}
                value={draft.model}
                placeholder={translate("manageChooseFromProviderCatalog")}
                choices={provider.modelPresets.map((item) => ({
                  value: item.value,
                  label: item.label,
                }))}
                disabled={disabled}
                onChange={(model) => patch("model", model)}
              />
            </div>
          )}
          {preset?.parameters.map((parameter) => {
            const current = parameterValue(parameter.name);
            const unavailable =
              parameterConnection?.model === draft.model &&
              parameterConnection.unavailableParameters?.includes(parameter.name) &&
              !Object.hasOwn(draft.paramValues ?? {}, parameter.name);
            return (
              <label key={parameter.name}>
                <span>{parameter.label}</span>
                {parameter.control === "number" ? (
                  <input
                    type="number"
                    step="any"
                    min={parameter.min}
                    max={parameter.max}
                    value={typeof current === "number" ? current : ""}
                    placeholder={
                      unavailable
                        ? translate("manageCheckValueOnDesktop")
                        : parameter.default === undefined
                          ? translate("manageUnset")
                          : translate("manageCatalogSuggestion", { 0: String(parameter.default) })
                    }
                    onChange={(event) =>
                      patchParameter(
                        parameter.name,
                        event.target.value === "" ? null : Number(event.target.value),
                      )
                    }
                  />
                ) : (
                  <select
                    value={
                      unavailable
                        ? "__unavailable"
                        : current === undefined || current === null
                          ? ""
                          : String(current)
                    }
                    onChange={(event) =>
                      patchParameter(
                        parameter.name,
                        event.target.value === ""
                          ? null
                          : parameter.control === "toggle"
                            ? event.target.value === "true"
                            : event.target.value,
                      )
                    }
                  >
                    {unavailable ? (
                      <option value="__unavailable" disabled>
                        {translate("manageCheckValueOnDesktop")}
                      </option>
                    ) : null}
                    <option value="">
                      {translate("manageUnset")}
                      {parameter.default !== undefined
                        ? translate("manageCatalogSuggestionParenthetic", {
                            0: String(parameter.default),
                          })
                        : ""}
                    </option>
                    {(parameter.control === "toggle"
                      ? ["true", "false"]
                      : (parameter.options ?? [])
                    ).map((option) => (
                      <option key={option} value={option}>
                        {parameter.control === "toggle"
                          ? option === "true"
                            ? translate("manageOn")
                            : translate("manageOff")
                          : option}
                      </option>
                    ))}
                  </select>
                )}
                {unavailable ? <small>{translate("managePreserveParameter")}</small> : null}
              </label>
            );
          })}
          {!!preset?.parameters.length && (
            <p className="config-full-width config-help">
              {translate("managePreserveAdvancedParameters")}
            </p>
          )}
          {!preset?.parameters.length && draft.model && (
            <p className="config-full-width config-help">
              {translate("manageNoMobileModelParameters")}
            </p>
          )}
          <label className="config-full-width">
            <span>{translate("manageProviderUrl")}</span>
            <input
              type="url"
              aria-label={translate("manageProviderUrl")}
              value={draft.baseUrl}
              onChange={(event) => patch("baseUrl", event.target.value)}
              placeholder={provider?.defaultBaseUrl || translate("manageUseDefaultProviderUrl")}
              autoComplete="off"
            />
            <small>{translate("manageCompatibleProviderUrl")}</small>
          </label>
          <label className="config-full-width">
            <span>
              API Key{" "}
              {connection?.hasApiKey && (
                <span className="config-field-meta">{translate("manageConfigured")}</span>
              )}
            </span>
            <input
              type="password"
              aria-label="API Key"
              required={provider?.needsKey && !connection?.hasApiKey}
              value={draft.apiKey}
              onChange={(event) => patch("apiKey", event.target.value)}
              placeholder={
                connection?.hasApiKey
                  ? translate("manageKeepApiKey")
                  : provider?.needsKey
                    ? translate("manageEnterApiKey")
                    : translate("manageOptional")
              }
              autoComplete="new-password"
              spellCheck={false}
            />
            <small>
              {connection?.hasApiKey
                ? translate("manageSecretHeldByHost")
                : translate("manageSecretHeldByWorkspace")}
            </small>
          </label>
        </div>
        {duplicateId && (
          <p className="config-error config-message" role="alert">
            {translate("manageDuplicateConnectionName")}
          </p>
        )}
        <p className="config-help">{translate("manageTestModelAfterSave")}</p>
        {discardAsked && (
          <div className="config-remove-confirm" role="alert">
            <p>{translate("manageDiscardConnectionChanges")}</p>
            <div className="config-form-actions">
              <button
                ref={continueButton}
                type="button"
                className="config-button"
                onClick={(event) => {
                  continueSource.current =
                    document.activeElement === event.currentTarget ? event.currentTarget : null;
                  setDiscardAsked(false);
                }}
              >
                {translate("manageKeepEditing")}
              </button>
              <button
                type="button"
                className="config-button config-button-danger"
                onClick={() => onDone(!!formRef.current?.contains(document.activeElement))}
              >
                {translate("manageDiscardChanges")}
              </button>
            </div>
          </div>
        )}
        <div className="config-form-actions">
          <button
            type="button"
            className="config-button config-button-quiet"
            onClick={() =>
              dirty
                ? setDiscardAsked(true)
                : onDone(!!formRef.current?.contains(document.activeElement))
            }
          >
            {translate("cancel")}
          </button>
          <button
            type="submit"
            className="config-button config-button-primary"
            disabled={duplicateId || outdated}
          >
            {translate("manageSaveConnection")}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function Empty({ title, description }: { title: string; description: string }) {
  return (
    <div className="config-empty">
      <span aria-hidden="true">◇</span>
      <h3>{title}</h3>
      <p>{description}</p>
    </div>
  );
}
