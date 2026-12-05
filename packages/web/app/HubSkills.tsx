import {
  currentWorkbenchText,
  useWorkbenchLanguage,
  type WorkbenchMessage,
} from "./workbench-i18n.js";
import React from "react";
import { ApiError } from "./auth.js";
import { setSkillEnabled } from "./configuration.js";
import {
  readSkills,
  readManagedSkill,
  createSkill,
  editSkill,
  removeSkill,
  previewGithubSkills,
  installGithubSkill,
  previewSkillUpdate,
  applySkillUpdate,
  newSkillContent,
  validSkillName,
  visibleSkills,
  type ManagedSkill,
  type SkillsSnapshot,
  type SkillDetail,
  type GithubPreview,
  type SkillUpdatePreview,
  type SkillMutationResult,
} from "./skills-management.js";
import "./hub-skills.css";

interface Props {
  onAuthLost: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onChanged?: () => void;
  configurationVersion?: number;
}
type Pane =
  | { kind: "create" }
  | { kind: "detail"; detail: SkillDetail }
  | { kind: "import"; preview?: GithubPreview }
  | { kind: "update"; preview: SkillUpdatePreview }
  | { kind: "remove"; skill: ManagedSkill };
type Run = <T>(
  label: string,
  work: (signal: AbortSignal) => Promise<T>,
  mutation?: boolean,
  source?: HTMLElement,
) => Promise<T | undefined>;
interface FocusRequest {
  source: HTMLElement;
  cancelled: boolean;
}
const sourceLabels = {
  project: "manageWorkspace",
  user: "manageMcpUserScope",
  plugin: "managePlugin",
  "panel-app": "managePanelApp",
} as const satisfies Record<ManagedSkill["source"], WorkbenchMessage>;

export function HubSkills({
  onAuthLost,
  onChanged,
  onDirtyChange,
  configurationVersion = 0,
}: Props) {
  const { translate } = useWorkbenchLanguage();
  const [snapshot, setSnapshot] = React.useState<SkillsSnapshot | null>(null);
  const [pane, setPane] = React.useState<Pane | null>(null);
  const [query, setQuery] = React.useState("");
  const [scope, setScope] = React.useState("all");
  const [busy, setBusy] = React.useState("");
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [reload, setReload] = React.useState(0);
  const [paneDirty, setPaneDirty] = React.useState(false);
  const [discardAsked, setDiscardAsked] = React.useState(false);
  const operation = React.useRef<AbortController | null>(null);
  const read = React.useRef<AbortController | null>(null);
  const queuedRefresh = React.useRef(false);
  const callbacks = React.useRef({ onAuthLost, onChanged });
  callbacks.current = { onAuthLost, onChanged };
  const heading = React.useRef<HTMLHeadingElement | null>(null);
  const opener = React.useRef<HTMLElement | null>(null);
  const panel = React.useRef<HTMLElement | null>(null);
  const search = React.useRef<HTMLInputElement | null>(null);
  const focusRequest = React.useRef<FocusRequest | null>(null);
  const operationFocus = React.useRef<FocusRequest | null>(null);
  const discardSource = React.useRef<HTMLElement | null>(null);
  const pendingFocus = React.useRef<{
    request: FocusRequest | null;
    target: "pane" | "opener" | "editor";
  } | null>(null);

  const captureFocus = (source: Element | null = document.activeElement) => {
    const request =
      source instanceof HTMLElement && source !== document.body
        ? { source, cancelled: false }
        : null;
    focusRequest.current = request;
    return request;
  };
  React.useEffect(() => {
    const cancelOutside = (target: EventTarget | null) => {
      const request = focusRequest.current;
      if (request && target instanceof Node && !request.source.contains(target))
        request.cancelled = true;
    };
    const onPointerDown = (event: PointerEvent) => cancelOutside(event.target);
    const onFocusIn = (event: FocusEvent) => {
      if (event.target !== document.body) cancelOutside(event.target);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget && event.relatedTarget !== document.body)
        cancelOutside(event.relatedTarget);
    };
    const onBlur = () => {
      if (focusRequest.current) focusRequest.current.cancelled = true;
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("blur", onBlur);
      focusRequest.current = null;
      pendingFocus.current = null;
    };
  }, []);
  React.useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || (pending.target === "opener" && (pane || busy))) return;
    pendingFocus.current = null;
    const { request } = pending;
    const active = document.activeElement;
    if (
      pending.target === "pane" &&
      active instanceof HTMLElement &&
      search.current?.closest(".skills-filter")?.contains(active)
    )
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (
      !request ||
      request !== focusRequest.current ||
      request.cancelled ||
      (active !== document.body && !request.source.contains(active))
    )
      return;
    focusRequest.current = null;
    const target =
      pending.target === "pane"
        ? heading.current
        : pending.target === "editor"
          ? discardSource.current
          : opener.current;
    if (target?.isConnected && !target.matches(":disabled")) target.focus();
    else if (pending.target === "opener") search.current?.focus();
    else panel.current?.querySelector<HTMLElement>("input, textarea")?.focus();
  }, [pane, busy, discardAsked]);

  const report = React.useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) callbacks.current.onAuthLost();
    else
      setError(
        cause instanceof Error ? cause.message : currentWorkbenchText("manageSkillOperationFailed"),
      );
  }, []);

  React.useEffect(
    () => () => {
      operation.current?.abort();
      read.current?.abort();
    },
    [],
  );
  React.useEffect(() => {
    if (operation.current) {
      queuedRefresh.current = true;
      return;
    }
    const controller = new AbortController();
    read.current = controller;
    void readSkills(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setSnapshot(next);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) report(cause);
      });
    return () => controller.abort();
  }, [reload, configurationVersion, report]);
  const open = (next: Pane, fromOperation = false, source?: HTMLElement) => {
    const request = fromOperation ? operationFocus.current : captureFocus(source);
    if (!pane) opener.current = request?.source ?? null;
    pendingFocus.current = { request, target: "pane" };
    setError("");
    setNotice("");
    setPaneDirty(false);
    setDiscardAsked(false);
    setPane(next);
  };
  const finishClose = (fromOperation = false) => {
    const request = fromOperation
      ? operationFocus.current
      : panel.current?.contains(document.activeElement)
        ? captureFocus()
        : null;
    pendingFocus.current = { request, target: "opener" };
    setPane(null);
    setPaneDirty(false);
    setDiscardAsked(false);
    setError("");
  };
  const close = () => {
    if (operation.current) return;
    if (paneDirty) {
      discardSource.current = panel.current?.contains(document.activeElement)
        ? (document.activeElement as HTMLElement | null)
        : null;
      setDiscardAsked(true);
      return;
    }
    finishClose();
  };
  const run: Run = async (label, work, mutation = false, source) => {
    if (operation.current) return undefined;
    operationFocus.current = captureFocus(source);
    read.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const result = await work(controller.signal);
      if (controller.signal.aborted) return undefined;
      if (mutation) {
        try {
          const next = await readSkills(controller.signal);
          if (!controller.signal.aborted) setSnapshot(next);
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 401) throw cause;
          if (!controller.signal.aborted) setError(translate("manageSkillsChangedRefreshFailed"));
        }
        if (controller.signal.aborted) return undefined;
        setNotice((result as SkillMutationResult).message || translate("manageSkillsSaved"));
        callbacks.current.onChanged?.();
      }
      return result;
    } catch (cause) {
      if (!controller.signal.aborted) report(cause);
      return undefined;
    } finally {
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) {
        setBusy("");
        if (queuedRefresh.current) {
          queuedRefresh.current = false;
          setReload((value) => value + 1);
        }
      }
    }
  };

  React.useEffect(() => {
    onDirtyChange?.(paneDirty || !!busy);
    return () => onDirtyChange?.(false);
  }, [paneDirty, busy, onDirtyChange]);

  const skills = visibleSkills(snapshot?.skills ?? [], query, scope);
  return (
    <section
      className="hub-skills"
      aria-labelledby="skills-title"
      onKeyDown={(event) => {
        if (event.key === "Escape" && pane && !busy) {
          event.preventDefault();
          close();
        }
      }}
    >
      <header className="skills-heading">
        <div>
          <span className="skills-eyebrow">{translate("manageWorkspaceCapabilities")}</span>
          <h1 id="skills-title">Skills</h1>
          <p>{translate("manageSkillsPurpose")}</p>
        </div>
        <div className="skills-actions">
          <button
            className="config-button"
            disabled={!!busy || !!pane}
            onClick={(event) => open({ kind: "import" }, false, event.currentTarget)}
          >
            {translate("manageImportFromGitHub")}
          </button>
          <button
            className="config-button config-button-primary"
            disabled={!!busy || !!pane}
            onClick={(event) => open({ kind: "create" }, false, event.currentTarget)}
          >
            {translate("manageAddSkill")}
          </button>
        </div>
      </header>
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
        <p className="skills-progress" role="status">
          {busy}…
        </p>
      )}
      {pane && (
        <section
          ref={panel}
          className="skills-workspace-panel"
          aria-labelledby="skills-panel-title"
        >
          <header>
            <h2 id="skills-panel-title" ref={heading} tabIndex={-1}>
              {pane.kind === "create"
                ? translate("manageCreateSkill")
                : pane.kind === "detail"
                  ? pane.detail.editable
                    ? translate("manageEditNamed", { 0: pane.detail.name })
                    : pane.detail.name
                  : pane.kind === "import"
                    ? translate("manageImportFromGitHub")
                    : pane.kind === "update"
                      ? translate("manageUpdateNamed", { 0: pane.preview.name })
                      : translate("manageRemoveNamed", { 0: pane.skill.name })}
            </h2>
            <button className="config-button config-button-quiet" disabled={!!busy} onClick={close}>
              {translate("manageClose")}
            </button>
          </header>
          {discardAsked && (
            <div className="skills-discard-confirm" role="alert">
              <p>{translate("manageSkillCloseDiscard")}</p>
              <div className="skills-actions">
                <button
                  className="config-button"
                  onClick={() => {
                    pendingFocus.current = { request: captureFocus(), target: "editor" };
                    setDiscardAsked(false);
                  }}
                >
                  {translate("manageKeepEditing")}
                </button>
                <button className="config-button skills-danger" onClick={() => finishClose()}>
                  {translate("manageDiscardAndClose")}
                </button>
              </div>
            </div>
          )}
          {(pane.kind === "create" || pane.kind === "detail") && (
            <SkillEditor
              key={pane.kind === "detail" ? pane.detail.name + pane.detail.revision : "create"}
              detail={pane.kind === "detail" ? pane.detail : undefined}
              busy={!!busy}
              run={run}
              onSaved={() => finishClose(true)}
              onDirtyChange={setPaneDirty}
            />
          )}
          {pane.kind === "import" && (
            <GithubImporter
              key={pane.preview?.reviewToken ?? "url"}
              preview={pane.preview}
              busy={!!busy}
              run={run}
              onPreview={(preview) => open({ kind: "import", preview }, true)}
              onInstalled={() => finishClose(true)}
            />
          )}
          {pane.kind === "update" && (
            <UpdatePreview
              preview={pane.preview}
              busy={!!busy}
              run={run}
              onUpdated={() => finishClose(true)}
            />
          )}
          {pane.kind === "remove" && (
            <div className="skills-remove-confirm">
              <p>{translate("manageRemoveSkillQuestion", { 0: pane.skill.name })}</p>
              <p className="config-help">{translate("manageRemoveSkillHistory")}</p>
              <div className="skills-actions">
                <button className="config-button" disabled={!!busy} onClick={close}>
                  {translate("cancel")}
                </button>
                <button
                  className="config-button skills-danger"
                  disabled={!!busy}
                  onClick={() => {
                    void run(
                      translate("manageRemovingSkill"),
                      (signal) => removeSkill(pane.skill.name, pane.skill.revision, signal),
                      true,
                    ).then((result) => {
                      if (result) finishClose(true);
                    });
                  }}
                >
                  {translate("manageConfirmRemoval")}
                </button>
              </div>
            </div>
          )}
        </section>
      )}
      <div className="skills-filter">
        <label>
          <span className="config-sr-only">{translate("manageSearchSkills")}</span>
          <input
            ref={search}
            type="search"
            aria-label={translate("manageSearchSkills")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={translate("manageSearchSkillsPlaceholder")}
          />
        </label>
        <select
          aria-label={translate("manageSkillSource")}
          value={scope}
          onChange={(event) => setScope(event.target.value)}
        >
          <option value="all">{translate("manageAllSkillSources")}</option>
          {Object.entries(sourceLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button
          className="config-button config-button-quiet"
          disabled={!!busy}
          onClick={() => {
            setError("");
            setReload((value) => value + 1);
          }}
        >
          {translate("manageRefresh")}
        </button>
      </div>
      {!snapshot && !error ? (
        <p className="config-help">{translate("manageLoadingSkills")}</p>
      ) : snapshot ? (
        <p className="skills-count">
          {skills.length === snapshot.skills.length
            ? translate("manageSkillCount", { 0: skills.length })
            : translate("manageFilteredSkillCount", {
                0: skills.length,
                1: snapshot.skills.length,
              })}
          {" · "}
          {translate("manageEnabledSkillCount", {
            0: snapshot.skills.filter((skill) => skill.enabled).length,
          })}
        </p>
      ) : null}
      {snapshot && !skills.length && (
        <div className="skills-empty">
          <h2>
            {query || scope !== "all"
              ? translate("manageNoMatchingSkills")
              : translate("manageStartWithCommonWorkflow")}
          </h2>
          <p>
            {query || scope !== "all"
              ? translate("manageAdjustSkillFilters")
              : translate("manageCreateOrImportSkill")}
          </p>
        </div>
      )}
      <div className="skills-list">
        {skills.map((skill) => (
          <article className="skills-card" key={skill.name}>
            <div className="skills-card-heading">
              <div>
                <h2>{skill.name}</h2>
                <span className="config-badge">{translate(sourceLabels[skill.source])}</span>
                {skill.origin && <span className="config-badge">GitHub</span>}
              </div>
              <button
                className="config-switch"
                role="switch"
                aria-checked={skill.enabled}
                aria-label={`${skill.enabled ? translate("manageDisable") : translate("manageEnable")} ${skill.name}`}
                disabled={!!busy || !!skill.disabledReason}
                title={skill.disabledReason}
                onClick={() => {
                  void run(
                    translate("manageUpdatingSkill"),
                    async (signal) => {
                      await setSkillEnabled(skill.name, !skill.enabled, signal);
                      return {
                        ok: true,
                        name: skill.name,
                        message: skill.enabled
                          ? translate("manageSkillDisabledNextRun")
                          : translate("manageSkillEnabledNextRun"),
                      };
                    },
                    true,
                  );
                }}
              >
                <span />
              </button>
            </div>
            <p>{skill.description || translate("manageNoSkillDescription")}</p>
            {skill.origin && (
              <p className="skills-source">
                {skill.origin.url.replace("https://github.com/", "")} · {skill.origin.ref} ·{" "}
                {skill.origin.commit.slice(0, 8)}
              </p>
            )}
            {skill.readOnlyReason && <p className="config-help">{skill.readOnlyReason}</p>}
            {skill.disabledReason && <p className="config-help">{skill.disabledReason}</p>}
            <footer className="skills-actions">
              <button
                className="config-button config-button-quiet"
                disabled={!!busy || !!pane}
                onClick={(event) => {
                  void run(
                    translate("manageLoadingSkill"),
                    (signal) => readManagedSkill(skill.name, signal),
                    false,
                    event.currentTarget,
                  ).then((detail) => {
                    if (detail) open({ kind: "detail", detail }, true);
                  });
                }}
              >
                {skill.editable
                  ? translate("manageViewAndEditSkill")
                  : translate("manageViewSkillInstructions")}
              </button>
              {skill.editable && skill.origin && (
                <button
                  className="config-button config-button-quiet"
                  disabled={!!busy || !!pane}
                  onClick={(event) => {
                    void run(
                      translate("manageCheckingSkillUpdate"),
                      (signal) => previewSkillUpdate(skill.name, skill.revision, signal),
                      false,
                      event.currentTarget,
                    ).then((preview) => {
                      if (preview?.changed) open({ kind: "update", preview }, true);
                      else if (preview)
                        setNotice(translate("manageSkillAlreadyCurrent", { 0: skill.name }));
                    });
                  }}
                >
                  {translate("manageCheckUpdates")}
                </button>
              )}
              {skill.removable && (
                <button
                  className="config-button config-button-quiet skills-remove"
                  disabled={!!busy || !!pane}
                  onClick={(event) => open({ kind: "remove", skill }, false, event.currentTarget)}
                >
                  {translate("manageRemove")}
                </button>
              )}
            </footer>
          </article>
        ))}
      </div>
      {snapshot && (
        <details className="skills-directories">
          <summary>{translate("manageSkillStorage")}</summary>
          <p>{translate("manageSkillStorageDescription")}</p>
          <ul>
            {snapshot.directories.map((directory) => (
              <li key={directory}>
                <code>{directory}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function SkillEditor({
  detail,
  busy,
  run,
  onSaved,
  onDirtyChange,
}: {
  detail?: SkillDetail;
  busy: boolean;
  run: Run;
  onSaved: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const [name, setName] = React.useState(detail?.name ?? "my-skill");
  const [draftLanguage] = React.useState(language);
  const [content, setContent] = React.useState(
    () => detail?.content ?? newSkillContent("my-skill", draftLanguage),
  );
  // The revision a save is based on. After a conflict the user can read the
  // latest version and explicitly adopt it as the base for their draft; the
  // page refresh alone never moves it, so another device's save is not
  // overwritten silently.
  const [base, setBase] = React.useState(detail);
  const [conflict, setConflict] = React.useState(false);
  const [latest, setLatest] = React.useState<SkillDetail | null>(null);
  const dirty = content !== base?.content;
  const editable = !detail || detail.editable;
  React.useEffect(() => {
    onDirtyChange(
      editable &&
        (base
          ? content !== base.content
          : name !== "my-skill" || content !== newSkillContent("my-skill", draftLanguage)),
    );
  }, [content, name, base, editable, onDirtyChange, draftLanguage]);
  return (
    <form
      className="skills-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void run(
          base ? translate("manageSavingSkill") : translate("manageCreatingSkill"),
          (signal) =>
            base
              ? editSkill(base.name, content, base.revision, signal).catch((cause) => {
                  if (cause instanceof ApiError && cause.status === 409) setConflict(true);
                  throw cause;
                })
              : createSkill(name.trim(), content, signal),
          true,
        ).then((result) => {
          if (result) onSaved();
        });
      }}
    >
      <fieldset disabled={busy}>
        {!detail && (
          <label>
            <span>{translate("manageName")}</span>
            <input
              required
              value={name}
              maxLength={128}
              onChange={(event) => {
                const next = event.target.value;
                if (content === newSkillContent(name, draftLanguage))
                  setContent(newSkillContent(next, draftLanguage));
                setName(next);
              }}
              aria-describedby="skill-name-help"
              aria-label={translate("manageSkillName")}
            />
            <small id="skill-name-help">{translate("manageSkillNameRules")}</small>
            {!validSkillName(name) && (
              <span className="skills-field-error">{translate("manageInvalidSkillName")}</span>
            )}
          </label>
        )}
        <label>
          <span>
            {editable ? "SKILL.md" : translate("manageSkillInstructions")}
            {base && editable && dirty && (
              <small className="skills-unsaved">{translate("manageUnsaved")}</small>
            )}
          </span>
          <textarea
            value={content}
            readOnly={!editable}
            onChange={(event) => setContent(event.target.value)}
            rows={18}
            spellCheck={false}
            aria-label={translate("manageSkillMarkdown")}
          />
        </label>
        {base && editable && conflict && (
          <div className="skills-conflict" role="alert">
            <p className="config-help">{translate("manageSkillChangedElsewhere")}</p>
            {latest ? (
              <>
                <label>
                  <span>{translate("manageLatestVersion")}</span>
                  <textarea
                    value={latest.content}
                    readOnly
                    rows={10}
                    spellCheck={false}
                    aria-label={translate("manageLatestContent")}
                  />
                </label>
                <button
                  type="button"
                  className="config-button"
                  onClick={() => {
                    setBase(latest);
                    setLatest(null);
                    setConflict(false);
                  }}
                >
                  {translate("manageSaveDraftOverLatest")}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="config-button"
                onClick={() => {
                  void run(translate("manageReadingLatestSkill"), (signal) =>
                    readManagedSkill(base.name, signal),
                  ).then((next) => {
                    if (next) setLatest(next);
                  });
                }}
              >
                {translate("manageReadLatestVersion")}
              </button>
            )}
          </div>
        )}
        {detail?.origin && editable && (
          <p className="config-help">{translate("manageSkillManualEditHint")}</p>
        )}
        {editable && (
          <div className="skills-actions">
            <span className="config-help">{translate("manageSkillMarkdownHint")}</span>
            <button
              className="config-button config-button-primary"
              type="submit"
              disabled={!content.trim() || (!base && !validSkillName(name)) || (!!base && !dirty)}
            >
              {base ? translate("manageSaveChanges") : translate("manageCreateSkill")}
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}

function GithubImporter({
  preview,
  busy,
  run,
  onPreview,
  onInstalled,
}: {
  preview?: GithubPreview;
  busy: boolean;
  run: Run;
  onPreview: (preview: GithubPreview) => void;
  onInstalled: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const [url, setUrl] = React.useState("");
  const [selected, setSelected] = React.useState(preview?.skills[0]?.pathInRepo ?? "");
  const [name, setName] = React.useState(preview?.skills[0]?.name ?? "");
  if (!preview)
    return (
      <form
        className="skills-import-url"
        onSubmit={(event) => {
          event.preventDefault();
          void run(translate("manageCheckingGitHubSource"), (signal) =>
            previewGithubSkills(url, signal),
          ).then((result) => {
            if (result) onPreview(result);
          });
        }}
      >
        <label>
          <span>{translate("manageSkillGitHubUrl")}</span>
          <input
            type="url"
            required
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://github.com/owner/repository/tree/main/skills/example"
            disabled={busy}
          />
        </label>
        <p className="config-help">{translate("manageSkillImportPreviewHint")}</p>
        <button className="config-button config-button-primary" disabled={busy || !url.trim()}>
          {translate("managePreviewSource")}
        </button>
      </form>
    );
  return (
    <form
      className="skills-import-preview"
      onSubmit={(event) => {
        event.preventDefault();
        void run(
          translate("manageImportingSkill"),
          (signal) => installGithubSkill(preview.reviewToken, selected, name, signal),
          true,
        ).then((result) => {
          if (result) onInstalled();
        });
      }}
    >
      <p>
        <a href={preview.repoUrl} target="_blank" rel="noreferrer">
          {preview.repoUrl.replace("https://github.com/", "")}
        </a>{" "}
        <span className="config-badge">{preview.commit.slice(0, 8)}</span>
      </p>
      {preview.warning && <p className="config-help">{preview.warning}</p>}
      <fieldset disabled={busy}>
        <legend>{translate("manageSelectSkill")}</legend>
        <div className="skills-source-choices">
          {preview.skills.map((skill) => (
            <label key={skill.pathInRepo}>
              <input
                type="radio"
                name="github-skill"
                checked={selected === skill.pathInRepo}
                onChange={() => {
                  setSelected(skill.pathInRepo);
                  setName(skill.name);
                }}
              />
              <span>
                <strong>{skill.name}</strong>
                <small>{skill.description || skill.pathInRepo}</small>
                {skill.alreadyInstalled && <small>{translate("manageDuplicateSkillName")}</small>}
              </span>
            </label>
          ))}
        </div>
        {!!preview.skills.length && (
          <>
            <label>
              <span>{translate("manageSkillInstallName")}</span>
              <input
                required
                maxLength={128}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <p className="config-help">{translate("manageSkillImportPinned")}</p>
            <button
              className="config-button config-button-primary"
              disabled={!selected || !validSkillName(name)}
              type="submit"
            >
              {translate("manageConfirmSkillImport")}
            </button>
          </>
        )}
      </fieldset>
    </form>
  );
}

function UpdatePreview({
  preview,
  busy,
  run,
  onUpdated,
}: {
  preview: SkillUpdatePreview;
  busy: boolean;
  run: Run;
  onUpdated: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return (
    <div className="skills-update-preview">
      <p>
        {translate("manageSkillSourceVersion")}
        <code>{preview.currentCommit.slice(0, 8)}</code> →{" "}
        <code>{preview.latestCommit.slice(0, 8)}</code>
      </p>
      <p>{translate("manageSkillUpdateHint")}</p>
      <details>
        <summary>
          {translate("manageSkillFilesToImport", { 0: preview.files?.length ?? 0 })}
        </summary>
        <ul>
          {preview.files?.map((file) => (
            <li key={file.path}>
              <code>{file.path}</code>
              <span>
                {Math.ceil(file.size / 1024)} KB
                {file.executable ? ` ${translate("manageSkillExecutableScript")}` : ""}
              </span>
            </li>
          ))}
        </ul>
      </details>
      <label>
        <span>{translate("manageNewSkillMarkdown")}</span>
        <textarea
          value={preview.content ?? ""}
          readOnly
          rows={16}
          aria-label={translate("manageUpdatedSkillMarkdown")}
        />
      </label>
      <button
        className="config-button config-button-primary"
        disabled={busy || !preview.reviewToken}
        onClick={() => {
          void run(
            translate("manageUpdatingSkill"),
            (signal) => applySkillUpdate(preview.reviewToken!, signal),
            true,
          ).then((result) => {
            if (result) onUpdated();
          });
        }}
      >
        {translate("manageConfirmSkillUpdate")}
      </button>
    </div>
  );
}
