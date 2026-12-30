import {
  currentWorkbenchText,
  useWorkbenchLanguage,
  type WorkbenchMessage,
  type WorkbenchText,
} from "./workbench-i18n.js";
import { loadUILanguage } from "../src/lib/uiLanguage.js";
import { localizedPanelTitle } from "./panel-title.js";
import React from "react";
import type { GitPanelAppDiscoveryCandidate, GitPanelAppSourceInput } from "@cjhyy/code-shell-core";
import type {
  ManagedPanel,
  PanelCompatibility,
  PanelDiscovery,
  PanelReview,
  PanelSnapshot,
  PanelPackageHistory,
  PanelPackageRestoreReview,
} from "../src/panels.js";
import { api, ApiError } from "./auth.js";
import { apiUrl } from "./api-context.js";
import "./hub-panels.css";

const ROOT = "/api/v1/panels";
const OFFICIAL_REPOSITORY = "https://github.com/cjhyy/codeshell-panel-apps.git";
const permissionLabels: Readonly<Partial<Record<string, WorkbenchMessage>>> = {
  "context.session": "panelPermissionSession",
  "context.workspace": "panelPermissionWorkspaceContext",
  storage: "panelPermissionStorage",
  "external.open": "panelPermissionExternal",
  "agent.submitPrompt": "panelPermissionSubmit",
  "agent.task": "panelPermissionTasks",
  "workspace.info": "panelPermissionWorkspaceInfo",
  "workspace.read": "panelPermissionWorkspaceRead",
  "workspace.write": "panelPermissionWorkspaceWrite",
  "notifications.send": "panelPermissionNotify",
  "audio.transcribe": "panelPermissionTranscribe",
  "credentials.cookies": "panelPermissionCookies",
  "automations.manage": "panelPermissionAutomation",
  process: "panelPermissionProcess",
  media: "panelPermissionMedia",
  "media.capture": "panelPermissionCapture",
};

export interface HubPanelsProps {
  website?: boolean;
  hasProjectOptions?: boolean;
  onAuthLost: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onChanged?: () => void;
  onOpen: (panel: ManagedPanel) => void;
  host?: "desktop" | "server";
  configurationVersion?: number;
}

function Compatibility({
  value,
  translate,
}: {
  value: PanelCompatibility;
  translate: WorkbenchText;
}) {
  if (value.supported && value.reasons.length === 0) return null;
  // A usable panel's limits are reference detail; folded, they no longer
  // outweigh the panel card itself.
  if (value.supported)
    return (
      <details className="panels-warning panels-limitations">
        <summary>{translate("panelLimitCount", { count: value.reasons.length })}</summary>
        <p>{translate("panelLimitHelp")}</p>
        <ul>
          {value.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      </details>
    );
  return (
    <div className="panels-warning">
      <strong>
        {value.supported ? translate("panelPartiallyAvailable") : translate("panelUnsupported")}
      </strong>
      {value.supported && <p>{translate("panelLimitHelp")}</p>}
      {value.reasons.length > 0 && (
        <ul>
          {value.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** One management UI for the Hub and the Desktop's paired Web workbench. */
export function HubPanels({
  website = false,
  hasProjectOptions = true,
  onAuthLost,
  onDirtyChange,
  onChanged,
  onOpen,
  host = "server",
  configurationVersion = 0,
}: HubPanelsProps) {
  const { language, translate } = useWorkbenchLanguage();
  const hostLabel = translate(host);
  const permissionLabel = (permission: string) => {
    const key = Object.hasOwn(permissionLabels, permission)
      ? permissionLabels[permission]
      : undefined;
    return key ? translate(key) : permission;
  };
  const panelTitle = (title: ManagedPanel["title"]) => localizedPanelTitle(title, language);
  const [snapshot, setSnapshot] = React.useState<PanelSnapshot>();
  const [url, setUrl] = React.useState("");
  const installSection = React.useRef<HTMLElement>(null);
  const [ref, setRef] = React.useState("");
  const [subdir, setSubdir] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [discovery, setDiscovery] = React.useState<PanelDiscovery>();
  const [review, setReview] = React.useState<PanelReview>();
  const [history, setHistory] = React.useState<PanelPackageHistory>();
  const [restoreReview, setRestoreReview] = React.useState<PanelPackageRestoreReview>();
  const [restoreStale, setRestoreStale] = React.useState(false);
  const [reviewSource, setReviewSource] = React.useState<GitPanelAppSourceInput>();
  const [batch, setBatch] = React.useState<{
    candidates: GitPanelAppDiscoveryCandidate[];
    position: number;
  }>();
  const [reviewStale, setReviewStale] = React.useState(false);
  const [bindAfterInstall, setBindAfterInstall] = React.useState(true);
  const [preserveBinding, setPreserveBinding] = React.useState(false);
  const [removing, setRemoving] = React.useState<ManagedPanel>();
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState<WorkbenchMessage>();
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [reload, setReload] = React.useState(0);
  const mounted = React.useRef(false);
  const operation = React.useRef<AbortController | undefined>(undefined);
  const read = React.useRef<AbortController | undefined>(undefined);
  const queuedRefresh = React.useRef(false);
  const restoreLease = React.useRef<{ target: string; token: string } | undefined>(undefined);
  const reviewHeading = React.useRef<HTMLHeadingElement>(null);
  const callbacks = React.useRef({ onAuthLost, onDirtyChange, onChanged, onOpen });
  callbacks.current = { onAuthLost, onDirtyChange, onChanged, onOpen };

  function discardRestoreLease(lease: { target: string; token: string }) {
    // Use the URL captured at issuance. api() would apply the newly selected
    // project to an unprefixed URL after leaving a local workspace.
    void fetch(lease.target, {
      method: "DELETE",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reviewToken: lease.token }),
      keepalive: true,
      signal: AbortSignal.timeout(5000),
    }).catch(() => {}); // Unknown/failed cleanup remains bounded by the Host TTL.
  }

  const dirty = !!(
    busy ||
    review ||
    history ||
    batch ||
    removing ||
    url.trim() ||
    ref.trim() ||
    subdir.trim()
  );
  const report = React.useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) callbacks.current.onAuthLost();
    else
      setError(
        cause instanceof Error ? cause.message : currentWorkbenchText("panelOperationFailed"),
      );
  }, []);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current?.abort();
      read.current?.abort();
      if (restoreLease.current) {
        discardRestoreLease(restoreLease.current);
        restoreLease.current = undefined;
      }
      callbacks.current.onDirtyChange?.(false);
    };
  }, []);
  React.useLayoutEffect(() => {
    callbacks.current.onDirtyChange?.(dirty);
  }, [dirty]);
  React.useEffect(() => {
    if (operation.current) {
      queuedRefresh.current = true;
      return;
    }
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    void api<PanelSnapshot>(apiUrl(ROOT), { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSnapshot(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) report(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reload, configurationVersion, report]);
  React.useEffect(() => {
    if (review) reviewHeading.current?.focus();
  }, [review?.reviewToken]);

  async function run<T>(
    label: WorkbenchMessage,
    path: string,
    method: string,
    body: Record<string, unknown>,
    mutation = false,
    onAbandoned?: (value: T) => void,
  ): Promise<T | undefined> {
    if (operation.current || !mounted.current) return undefined;
    const controller = new AbortController();
    operation.current = controller;
    read.current?.abort();
    setLoading(false);
    setBusy(label);
    setError("");
    setNotice("");
    // Capture the authorized workspace before any asynchronous work starts.
    const target = apiUrl(`${ROOT}${path}`);
    try {
      const result = await api<T>(target, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (controller.signal.aborted || !mounted.current) {
        onAbandoned?.(result);
        return undefined;
      }
      if (mutation) {
        queuedRefresh.current = true;
        callbacks.current.onChanged?.();
      }
      return result;
    } catch (cause) {
      if (controller.signal.aborted || !mounted.current) return undefined;
      if (cause instanceof ApiError && (cause.status === 409 || cause.status === 410)) {
        if (review) setReviewStale(true);
        if (restoreReview) setRestoreStale(true);
        queuedRefresh.current = true;
      }
      report(cause);
      return undefined;
    } finally {
      if (operation.current === controller) operation.current = undefined;
      if (mounted.current && !controller.signal.aborted) {
        setBusy(undefined);
        if (queuedRefresh.current) {
          queuedRefresh.current = false;
          setReload((value) => value + 1);
        }
      }
    }
  }

  const discover = async (source: GitPanelAppSourceInput) => {
    if (!(await cancelRestoreReview())) return;
    setHistory(undefined);
    setRestoreReview(undefined);
    setBatch(undefined);
    setReview(undefined);
    setRemoving(undefined);
    setDiscovery(undefined);
    const result = await run<PanelDiscovery>("panelReadingRepository", "/github/discover", "POST", {
      url: source.url,
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.subdir ? { subdir: source.subdir } : {}),
    });
    if (result) setDiscovery(result);
  };
  const previewSource = async (source: GitPanelAppSourceInput) => {
    if (!(await cancelRestoreReview())) return;
    setHistory(undefined);
    setRestoreReview(undefined);
    const result = await run<PanelReview>("panelPreparingReview", "/preview", "POST", { source });
    if (result) {
      setRemoving(undefined);
      setReviewSource(source);
      setReview(result);
      setReviewStale(false);
      setPreserveBinding(false);
      setBindAfterInstall(!!snapshot?.hasProject && result.compatibility.supported);
    }
  };
  const previewUpdate = async (panel: ManagedPanel) => {
    if (!(await cancelRestoreReview())) return;
    setHistory(undefined);
    setRestoreReview(undefined);
    const result = await run<PanelReview>(
      "panelCheckingUpdate",
      `/${encodeURIComponent(panel.id)}/update-preview`,
      "POST",
      { expectedRevision: panel.revision },
    );
    if (result) {
      setRemoving(undefined);
      setReviewSource(undefined);
      setReview(result);
      setReviewStale(false);
      setPreserveBinding(panel.bound);
      setBindAfterInstall(panel.bound && result.compatibility.supported);
    }
  };
  const renewReview = () => {
    if (!review) return;
    if (review.kind === "update") {
      const current = snapshot?.panels.find((panel) => panel.id === review.preview.id);
      if (current) void previewUpdate(current);
      else {
        setError(translate("panelReinstallRequired"));
        setReview(undefined);
      }
    } else if (reviewSource) void previewSource(reviewSource);
  };
  const clearImport = () => {
    setBatch(undefined);
    setDiscovery(undefined);
    setUrl("");
    setRef("");
    setSubdir("");
  };
  const advanceBatch = async () => {
    setReview(undefined);
    if (!batch || batch.position + 1 >= batch.candidates.length) {
      clearImport();
      return;
    }
    const position = batch.position + 1;
    setBatch({ ...batch, position });
    await previewSource(batch.candidates[position].source);
  };
  const startBatch = async (candidates: GitPanelAppDiscoveryCandidate[]) => {
    if (!candidates.length) return;
    setBatch({ candidates, position: 0 });
    await previewSource(candidates[0].source);
  };
  const install = async () => {
    if (!review || reviewStale) return;
    if (review.expiresAt <= Date.now()) {
      setReviewStale(true);
      setError(translate("panelInstallReviewExpired"));
      return;
    }
    const result = await run<{ id: string }>(
      review.kind === "update" ? "panelUpdating" : "panelInstalling",
      "/install",
      "POST",
      { reviewToken: review.reviewToken, bind: bindAfterInstall },
      true,
    );
    if (!result) return;
    setNotice(
      currentWorkbenchText(
        review.kind === "update"
          ? bindAfterInstall
            ? "panelUpdatedBound"
            : "panelUpdated"
          : bindAfterInstall
            ? "panelInstalledBound"
            : "panelInstalled",
        { title: localizedPanelTitle(review.preview.title, loadUILanguage()) },
      ),
    );
    setReview(undefined);
    if (batch) await advanceBatch();
    else clearImport();
  };
  const setBinding = async (panel: ManagedPanel) => {
    const result = await run<PanelSnapshot>(
      panel.bound ? "panelUnbinding" : "panelBinding",
      `/${encodeURIComponent(panel.id)}/binding`,
      "PATCH",
      { bound: !panel.bound, expectedRevision: panel.revision },
      true,
    );
    if (result) {
      setSnapshot(result);
      setNotice(
        currentWorkbenchText(panel.bound ? "panelUnbound" : "panelBound", {
          title: localizedPanelTitle(panel.title, loadUILanguage()),
        }),
      );
    }
  };
  const cancelRestoreReview = async () => {
    if (!restoreReview) return true;
    const result = await run<{ cancelled: boolean }>(
      "panelClosingReview",
      "/restore/review",
      "DELETE",
      {
        reviewToken: restoreReview.reviewToken,
      },
    );
    if (!result?.cancelled) return false;
    restoreLease.current = undefined;
    setRestoreReview(undefined);
    return true;
  };
  const closeHistory = async () => {
    if (await cancelRestoreReview()) setHistory(undefined);
  };
  const loadHistory = async (panel: Pick<ManagedPanel, "id" | "revision">) => {
    if (!(await cancelRestoreReview())) return;
    setReview(undefined);
    setRemoving(undefined);
    setRestoreReview(undefined);
    setHistory(undefined);
    const result = await run<PanelPackageHistory>(
      "panelCheckingRetained",
      `/${encodeURIComponent(panel.id)}/versions`,
      "POST",
      {
        expectedRevision: panel.revision,
      },
    );
    if (result) {
      setHistory(result);
      setRestoreStale(false);
    }
  };
  const previewRestore = async (packageDigest: string) => {
    if (!history) return;
    if (!(await cancelRestoreReview())) return;
    const target = apiUrl(`${ROOT}/restore/review`);
    const result = await run<PanelPackageRestoreReview>(
      "panelReviewingProjectVersion",
      `/${encodeURIComponent(history.appId)}/restore-preview`,
      "POST",
      {
        packageDigest,
        expectedRevision: history.expectedRevision,
      },
      false,
      (value) => discardRestoreLease({ target, token: value.reviewToken }),
    );
    if (result) {
      if (!mounted.current) {
        discardRestoreLease({ target, token: result.reviewToken });
        return;
      }
      restoreLease.current = { target, token: result.reviewToken };
      setRestoreReview(result);
      setRestoreStale(false);
    }
  };
  const restore = async () => {
    if (!restoreReview || restorationStale) return;
    if (restoreReview.expiresAt <= Date.now()) {
      setRestoreStale(true);
      setError(translate("panelRestoreReviewExpired"));
      return;
    }
    const result = await run<{ id: string }>(
      "panelRestoring",
      "/restore",
      "POST",
      {
        reviewToken: restoreReview.reviewToken,
      },
      true,
    );
    if (result) {
      restoreLease.current = undefined;
      setNotice(
        currentWorkbenchText("panelRestored", {
          title: localizedPanelTitle(restoreReview.title, loadUILanguage()),
          version: restoreReview.version,
        }),
      );
      setHistory(undefined);
      setRestoreReview(undefined);
    }
  };
  const uninstall = async () => {
    if (
      !removing ||
      snapshot?.panels.find((panel) => panel.id === removing.id)?.revision !== removing.revision
    )
      return;
    const result = await run<{ removed: boolean }>(
      "panelUninstalling",
      `/${encodeURIComponent(removing.id)}`,
      "DELETE",
      { expectedRevision: removing.revision },
      true,
    );
    if (result?.removed) {
      setNotice(
        currentWorkbenchText("panelUninstalled", {
          title: localizedPanelTitle(removing.title, loadUILanguage()),
        }),
      );
      setRemoving(undefined);
    }
  };

  const unavailable = !!busy || !snapshot || !!batch;
  const needle = query.trim().toLowerCase();
  const rows = (snapshot?.panels ?? []).filter((panel) =>
    [...Object.values(panel.title), panel.id, panel.description ?? "", panel.source.label]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
  const pendingCandidates =
    discovery?.panels.filter(
      (candidate) =>
        !snapshot?.panels.some((panel) => panel.id === candidate.id) &&
        !snapshot?.issues?.some((issue) => issue.id === candidate.id) &&
        discovery.panels.filter((other) => other.id === candidate.id).length === 1,
    ) ?? [];
  const latestRemoval = removing && snapshot?.panels.find((panel) => panel.id === removing.id);
  const removalStale = !!removing && latestRemoval?.revision !== removing.revision;
  const installedReview =
    review?.kind === "update"
      ? snapshot?.panels.find((panel) => panel.id === review.preview.id)
      : undefined;

  const restorationStale =
    restoreStale ||
    (!!history &&
      (snapshot?.panels.find((panel) => panel.id === history.appId)?.revision ??
        snapshot?.issues?.find((issue) => issue.id === history.appId)?.revision) !==
        history.expectedRevision);
  return (
    <section className="hub-panels">
      <header className="panels-heading">
        <div>
          <h1>{translate("panels")}</h1>
          <p>
            {website
              ? translate(host === "desktop" ? "workspaceDesktopPanels" : "workspaceCloudPanels")
              : translate("panelInstallOverview")}
          </p>
        </div>
        <div className="panels-actions">
          <button disabled={!!busy || loading} onClick={() => setReload((value) => value + 1)}>
            {loading ? translate("panelRefreshing") : translate("manageRefresh")}
          </button>
          {website && (
            <button
              className="panels-primary"
              disabled={!!busy || !!batch}
              onClick={() => {
                installSection.current?.scrollIntoView({ block: "start" });
                installSection.current
                  ?.querySelector<HTMLInputElement>('input[type="url"]')
                  ?.focus({ preventScroll: true });
              }}
            >
              {translate("panelInstallGitHub")}
            </button>
          )}
        </div>
      </header>
      {!website && (
        <p className="panels-muted">{translate("panelHostExplanation", { host: hostLabel })}</p>
      )}
      {snapshot?.hasProject && (
        <div className="panels-muted panel-project-path">
          <p>
            {translate("panelBoundProject")}
            <code>{snapshot.workspace}</code>
          </p>
          {!website && host === "desktop" && <p>{translate("panelSharedWithDesktop")}</p>}
        </div>
      )}
      {snapshot && !snapshot.hasProject && (
        <div className="panels-warning">
          {translate(
            website && host === "desktop" && !hasProjectOptions
              ? "panelOpenDesktopProject"
              : "panelSelectProject",
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="panels-notice">
          {notice}
        </p>
      )}
      {busy && (
        <p role="status" className="panels-muted">
          {translate(busy)}
        </p>
      )}

      {snapshot?.issues
        ?.filter((issue) => issue.id.toLowerCase().includes(needle))
        .map((issue) => (
          <section
            className="panels-warning"
            key={issue.id}
            aria-label={translate("panelNeedsRepair")}
          >
            <h2>{issue.id}</h2>
            <p>
              {translate("panelRecordedVersion", {
                version: issue.version ?? translate("panelVersionUnrecorded"),
              })}
              {translate("panelUnavailablePackage")}
            </p>
            <p>{translate("panelRetainedData")}</p>
            <button
              disabled={!!busy || !issue.bound || !snapshot.canRestorePackages}
              onClick={() => void loadHistory(issue)}
            >
              {translate("panelCheckVersions")}
            </button>
          </section>
        ))}

      {history && (
        <section className="panels-review" aria-label={translate("panelRetainedVersions")}>
          <header className="panels-heading">
            <div>
              <h2>{translate("panelProjectVersionTitle", { title: panelTitle(history.title) })}</h2>
              <p>{translate("panelRecordedVersion", { version: history.current.version })}</p>
            </div>
            <button disabled={!!busy} onClick={() => void closeHistory()}>
              {translate("panelCloseHistory")}
            </button>
          </header>
          <p>{translate("panelRestoreScope")}</p>
          <p className="panels-warning">{translate("panelRestoreData")}</p>
          {history.current.unavailable && (
            <p role="status">{translate("panelPermissionsUnavailable")}</p>
          )}
          {history.unavailablePackages > 0 && (
            <p role="status">
              {translate("panelUnverifiedVersions", { count: history.unavailablePackages })}
            </p>
          )}
          {!history.versions.length && <p>{translate("panelNoRetainedVersions")}</p>}
          <div className="panels-grid">
            {history.versions.map((version) => (
              <article className="panels-card" key={version.packageDigest}>
                <h3>v{version.version}</h3>
                <small>
                  {translate("panelContentDigest", { id: version.packageDigest.slice(0, 12) })}
                </small>
                <Compatibility value={version.compatibility} translate={translate} />
                <button
                  disabled={
                    !!busy ||
                    !version.compatibility.supported ||
                    version.packageDigest === history.current.packageDigest
                  }
                  onClick={() => void previewRestore(version.packageDigest)}
                >
                  {version.packageDigest === history.current.packageDigest
                    ? translate("panelCurrentVersion")
                    : translate("panelReviewVersion", { version: version.version })}
                </button>
              </article>
            ))}
          </div>
          {restoreReview && (
            <section className="panels-confirm" aria-label={translate("panelConfirmRestore")}>
              <h3>
                v{restoreReview.current.version} → v{restoreReview.version}
              </h3>
              <h4>{translate("panelVersionPermissions")}</h4>
              {!restoreReview.permissions.length && <p>{translate("panelNoHostPermissions")}</p>}
              {restoreReview.permissions.map((permission) => (
                <div className="panels-permission" key={permission}>
                  <span>{permissionLabel(permission)}</span>
                  {restoreReview.addedPermissions.includes(permission) && (
                    <strong>
                      {restoreReview.current.unavailable
                        ? translate("panelReconfirmPermission")
                        : translate("panelNewPermission")}
                    </strong>
                  )}
                </div>
              ))}
              <Compatibility value={restoreReview.compatibility} translate={translate} />
              {restorationStale && <p role="alert">{translate("panelRestoreReviewChanged")}</p>}
              <button
                disabled={!!busy || restorationStale || !restoreReview.compatibility.supported}
                onClick={() => void restore()}
              >
                {translate("panelConfirmRestorePermissions")}
              </button>
            </section>
          )}
        </section>
      )}

      {batch && (
        <section className="panels-confirm" aria-label={translate("panelReviewSequentially")}>
          <p>
            {translate("panelReviewProgress", {
              position: batch.position + 1,
              count: batch.candidates.length,
              title: panelTitle(batch.candidates[batch.position].title),
            })}
          </p>
          <div className="panels-actions">
            {!review && (
              <button
                disabled={!!busy}
                onClick={() => void previewSource(batch.candidates[batch.position].source)}
              >
                {translate("panelReloadCandidate")}
              </button>
            )}
            <button disabled={!!busy} onClick={() => void advanceBatch()}>
              {translate("panelSkipCandidate")}
            </button>
            <button
              disabled={!!busy}
              onClick={() => {
                setBatch(undefined);
                setReview(undefined);
                setError("");
              }}
            >
              {translate("panelCancelBatch")}
            </button>
          </div>
        </section>
      )}

      {review && (
        <section className="panels-review" aria-labelledby="panel-review-heading">
          <header className="panels-heading">
            <div>
              <h2 id="panel-review-heading" ref={reviewHeading} tabIndex={-1}>
                {review.kind === "update"
                  ? translate("panelReviewUpdate")
                  : translate("panelReviewInstall")}
              </h2>
              <p>
                {panelTitle(review.preview.title)} · {review.preview.id} · v{review.preview.version}
              </p>
            </div>
            <button
              disabled={!!busy}
              onClick={() => {
                setBatch(undefined);
                setReview(undefined);
                setError("");
              }}
            >
              {translate("panelCancelReview")}
            </button>
          </header>
          {review.preview.description && <p>{review.preview.description}</p>}
          {installedReview && (
            <p className="panels-warning">
              {translate("panelVersionChange", {
                before: installedReview.version,
                after: review.preview.version,
              })}
              {installedReview.source.commit && (
                <>
                  <br />
                  {translate("panelCurrentCommit")}{" "}
                  <code>{installedReview.source.commit.slice(0, 12)}</code>
                  {" → "}
                  {translate("panelUpdatedCommit")} <code>{review.source.commit.slice(0, 12)}</code>
                </>
              )}
            </p>
          )}
          <section>
            <h3>{translate("panelInstallSource")}</h3>
            <dl>
              <dt>{translate("panelRepository")}</dt>
              <dd>{review.source.url}</dd>
              <dt>{translate("panelBranchTag")}</dt>
              <dd>{review.source.ref}</dd>
              <dt>{translate("panelPinnedCommit")}</dt>
              <dd>
                <code>{review.source.commit}</code>
              </dd>
              <dt>{translate("panelDirectory")}</dt>
              <dd>{review.source.subdir || translate("panelRepositoryRoot")}</dd>
              <dt>{translate("panelEntryPoint")}</dt>
              <dd>
                <code>{review.preview.entry}</code>
              </dd>
            </dl>
          </section>
          <section>
            <h3>{translate("panelRequestedPermissions")}</h3>
            {review.preview.permissions.length === 0 ? (
              <p className="panels-muted">{translate("panelNoHostPermissions")}</p>
            ) : (
              review.preview.permissions.map((permission) => (
                <div className="panels-permission" key={permission}>
                  <span>{permissionLabel(permission)}</span>
                  <small>{permission}</small>
                </div>
              ))
            )}
          </section>
          <section>
            <h3>{translate("panelBundledTools")}</h3>
            {!(review.preview.agent?.tools.length || review.preview.agent?.skills.length) ? (
              <p className="panels-muted">{translate("panelNoBundledTools")}</p>
            ) : (
              <div className="panels-badges">
                {review.preview.agent?.tools.map((tool) => (
                  <span key={tool.name} className="panels-badge" title={tool.description}>
                    {tool.name} ·{" "}
                    {tool.readOnly ? translate("panelToolReadOnly") : translate("panelCanModify")}
                  </span>
                ))}
                {review.preview.agent?.skills.map((skill) => (
                  <span key={skill} className="panels-badge">
                    Skill · {skill.split("/").at(-2) ?? skill}
                  </span>
                ))}
              </div>
            )}
          </section>
          <Compatibility value={review.compatibility} translate={translate} />
          {review.preview.warnings.length > 0 && (
            <div className="panels-warning">
              <ul>
                {review.preview.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          )}
          <footer>
            {!review.compatibility.supported && (
              <p className="panels-muted">
                {translate("panelUnsupportedOpen", { host: hostLabel })}
              </p>
            )}
            {preserveBinding ? (
              <p className="panels-muted">{translate("panelExistingBinding")}</p>
            ) : (
              <label className="panels-check">
                <input
                  type="checkbox"
                  checked={bindAfterInstall}
                  disabled={!!busy || !snapshot?.hasProject || !review.compatibility.supported}
                  onChange={(event) => setBindAfterInstall(event.target.checked)}
                />
                {translate("panelBindCurrent")}
              </label>
            )}
            {reviewStale ? (
              <div className="panels-actions">
                <span className="panels-muted">{translate("panelReviewChanged")}</span>
                <button disabled={!!busy} onClick={renewReview}>
                  {translate("panelReviewAgain")}
                </button>
              </div>
            ) : (
              <button className="panels-primary" disabled={!!busy} onClick={() => void install()}>
                {review.kind === "update"
                  ? translate("panelConfirmUpdate")
                  : translate("panelConfirmInstall")}
              </button>
            )}
          </footer>
        </section>
      )}

      <section className="panels-section" aria-labelledby="installed-panels-heading">
        <div className="panels-heading">
          <h2 id="installed-panels-heading">
            {translate("panelInstalledList")}
            {snapshot ? ` · ${snapshot.panels.length + (snapshot.issues?.length ?? 0)}` : ""}
          </h2>
          <input
            type="search"
            aria-label={translate("panelSearchInstalled")}
            placeholder={translate("panelSearchInstalled")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        {!snapshot && (
          <p className="panels-muted">
            {loading ? translate("panelReadingInstalled") : translate("panelInstalledUnavailable")}
          </p>
        )}
        {snapshot &&
          rows.length === 0 &&
          !snapshot.issues?.some((issue) => issue.id.toLowerCase().includes(needle)) && (
            <div className="panels-empty">
              <strong>
                {snapshot.panels.length || snapshot.issues?.length
                  ? translate("panelNoMatches")
                  : translate("panelNoInstalled")}
              </strong>
              <p className="panels-muted">
                {snapshot.panels.length || snapshot.issues?.length
                  ? translate("panelSearchHint")
                  : translate("panelInstallHint")}
              </p>
            </div>
          )}
        <div className="panels-grid">
          {rows.map((panel) => (
            <article className="panels-card" key={panel.id}>
              <div className="panels-card-heading">
                <h3>{panelTitle(panel.title)}</h3>
                <span className="panels-badge">v{panel.version}</span>
              </div>
              <small>{panel.id}</small>
              {panel.description && <p>{panel.description}</p>}
              <div className="panels-badges">
                <span
                  className={`panels-badge ${panel.enabled && panel.compatibility.supported ? "panels-badge-ready" : ""}`}
                >
                  {panel.globalDisabled
                    ? translate("panelDisabledGlobally")
                    : panel.bound
                      ? translate("panelBoundCurrentBadge")
                      : translate("panelUnboundCurrentBadge")}
                </span>
              </div>
              <dl>
                <dt>{translate("panelSource")}</dt>
                <dd>{panel.source.label}</dd>
                {panel.source.ref && (
                  <>
                    <dt>{translate("panelBranchTag")}</dt>
                    <dd>{panel.source.ref}</dd>
                  </>
                )}
              </dl>
              <Compatibility value={panel.compatibility} translate={translate} />
              {panel.globalDisabled && (
                <p className="panels-muted">{translate("panelEnableOnHost")}</p>
              )}
              <div className="panels-actions">
                <button
                  className="panels-primary"
                  disabled={
                    unavailable ||
                    !snapshot?.hasProject ||
                    !panel.bound ||
                    panel.globalDisabled ||
                    !panel.enabled ||
                    !panel.compatibility.supported
                  }
                  onClick={() => callbacks.current.onOpen(panel)}
                >
                  {translate("panelOpen")}
                </button>
                <button
                  disabled={
                    unavailable ||
                    !snapshot?.hasProject ||
                    (!panel.bound && (panel.globalDisabled || !panel.compatibility.supported))
                  }
                  onClick={() => void setBinding(panel)}
                >
                  {panel.bound ? translate("panelUnbind") : translate("panelBind")}
                </button>
                {panel.updatable && (
                  <button disabled={unavailable} onClick={() => void previewUpdate(panel)}>
                    {translate("manageCheckUpdates")}
                  </button>
                )}
                {snapshot?.canRestorePackages && panel.bound && (
                  <button disabled={unavailable} onClick={() => void loadHistory(panel)}>
                    {translate("panelProjectVersions")}
                  </button>
                )}
                <button
                  className="panels-danger"
                  disabled={unavailable}
                  onClick={async () => {
                    if (!(await cancelRestoreReview()) || !mounted.current) return;
                    setRemoving(panel);
                    setReview(undefined);
                    setHistory(undefined);
                    setRestoreReview(undefined);
                    setError("");
                    setNotice("");
                  }}
                >
                  {translate("panelUninstall")}
                </button>
              </div>
            </article>
          ))}
        </div>
        {removing && (
          <section className="panels-confirm" aria-label={translate("panelConfirmUninstall")}>
            <p>
              {translate("panelUninstallQuestion", {
                title: panelTitle(removing.title),
                version: removing.version,
                host: hostLabel,
              })}
            </p>
            <div className="panels-actions">
              <button disabled={!!busy} onClick={() => setRemoving(undefined)}>
                {translate("panelCancelUninstall")}
              </button>
              {removalStale && (
                <span className="panels-muted">
                  {latestRemoval
                    ? translate("panelModifiedElsewhere")
                    : translate("panelRemovedElsewhere")}
                </span>
              )}
              {removalStale && latestRemoval && (
                <button
                  disabled={!!busy || loading}
                  onClick={() => {
                    setRemoving(latestRemoval);
                    setError("");
                  }}
                >
                  {translate("panelViewLatest")}
                </button>
              )}
              <button
                className="panels-danger"
                disabled={!!busy || loading || removalStale}
                onClick={() => void uninstall()}
              >
                {translate("panelUninstallNow")}
              </button>
            </div>
          </section>
        )}
      </section>

      <section
        ref={installSection}
        className="panels-import panels-section"
        aria-labelledby="github-panels-heading"
      >
        <div className="panels-heading">
          <div>
            <h2 id="github-panels-heading">{translate("panelInstallGitHub")}</h2>
            <p>{translate("panelDiscoveryHint")}</p>
          </div>
          <button
            disabled={unavailable}
            onClick={() => {
              setUrl(OFFICIAL_REPOSITORY);
              setRef("");
              setSubdir("");
              void discover({ kind: "git", url: OFFICIAL_REPOSITORY });
            }}
          >
            {translate("panelOfficialRepository")}
          </button>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!url.trim()) return;
            void discover({
              kind: "git",
              url: url.trim(),
              ...(ref.trim() ? { ref: ref.trim() } : {}),
              ...(subdir.trim() ? { subdir: subdir.trim() } : {}),
            });
          }}
        >
          <label>
            {translate("panelGitHubRepositoryUrl")}
            <input
              type="url"
              placeholder="https://github.com/owner/repository"
              value={url}
              required
              disabled={!!busy || !!batch}
              onChange={(event) => {
                setUrl(event.target.value);
                setDiscovery(undefined);
              }}
            />
          </label>
          <details>
            <summary>{translate("panelSpecifyBranch")}</summary>
            <div className="panels-source-fields">
              <label>
                {translate("panelOptionalBranch")}
                <input
                  value={ref}
                  placeholder={translate("panelDefaultBranch")}
                  disabled={!!busy || !!batch}
                  onChange={(event) => {
                    setRef(event.target.value);
                    setDiscovery(undefined);
                  }}
                />
              </label>
              <label>
                {translate("panelOptionalSubdir")}
                <input
                  value={subdir}
                  placeholder={translate("panelSubdirExample")}
                  disabled={!!busy || !!batch}
                  onChange={(event) => {
                    setSubdir(event.target.value);
                    setDiscovery(undefined);
                  }}
                />
              </label>
            </div>
          </details>
          <div className="panels-actions">
            <button type="submit" disabled={unavailable || !url.trim()}>
              {translate("panelReadRepository")}
            </button>
            {(url || ref || subdir || discovery) && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => {
                  clearImport();
                  setReview(undefined);
                }}
              >
                {translate("panelClear")}
              </button>
            )}
          </div>
        </form>
        {discovery && (
          <div className="panels-candidates">
            <h3>{translate("panelFoundCount", { count: discovery.panels.length })}</h3>
            <p className="panels-muted">
              {discovery.source.url} · {discovery.source.ref} ·{" "}
              <code>{discovery.source.commit.slice(0, 12)}</code>
            </p>
            {discovery.panels.length === 0 && (
              <p className="panels-muted">{translate("panelDiscoveryEmpty")}</p>
            )}
            {pendingCandidates.length > 1 && (
              <div className="panels-actions panels-batch-start">
                <button disabled={unavailable} onClick={() => void startBatch(pendingCandidates)}>
                  {translate("panelReviewUninstalled", { count: pendingCandidates.length })}
                </button>
                <small>{translate("panelReviewSequenceHint")}</small>
              </div>
            )}
            <div className="panels-grid">
              {discovery.panels.map((candidate) => {
                const existing = snapshot?.panels.find((panel) => panel.id === candidate.id);
                return (
                  <article className="panels-card" key={`${candidate.id}:${candidate.subdir}`}>
                    <div className="panels-card-heading">
                      <h3>{panelTitle(candidate.title)}</h3>
                      <span className="panels-badge">v{candidate.version}</span>
                    </div>
                    {candidate.description && <p>{candidate.description}</p>}
                    <small>
                      {candidate.subdir === "."
                        ? translate("panelRepositoryRoot")
                        : candidate.subdir}
                    </small>
                    <div className="panels-actions">
                      <button
                        disabled={unavailable || !!(existing && !existing.updatable)}
                        onClick={() =>
                          existing
                            ? void previewUpdate(existing)
                            : void previewSource(candidate.source)
                        }
                      >
                        {existing
                          ? existing.updatable
                            ? translate("panelInstalledCheckUpdates")
                            : translate("panelInstalledOtherSource")
                          : translate("panelReviewInstallation")}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
            {discovery.issues.length > 0 && (
              <div className="panels-warning">
                <strong>{translate("panelSkippedDirectories")}</strong>
                <ul>
                  {discovery.issues.map((issue) => (
                    <li key={issue.subdir}>
                      {issue.subdir}：{issue.error}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>
    </section>
  );
}
