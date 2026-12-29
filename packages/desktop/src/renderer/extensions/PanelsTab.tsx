import { useSessionTitles } from "../app/useSessionTitles";
import { panelChangeErrorMessage } from "../../shared/panel-change-error";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Briefcase,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  FileArchive,
  FolderPlus,
  Github,
  LineChart,
  Loader2,
  Palette,
  PanelTop,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type {
  GitPanelAppDiscovery,
  GitPanelAppSourceInput,
  PanelAppExtensionSummary,
  PanelAppBindingState,
  PanelAppPreview,
  PanelAppSourceInput,
} from "../../preload/types";
import type { PanelAppChangeBlocker } from "../../shared/panel-apps";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n/I18nProvider";
import { loadProjects, projectLabel, type TrackedProject } from "../projects";
import { useAlert, useConfirm } from "../ui/DialogProvider";
import { useToast } from "../ui/ToastProvider";
import { ProjectTrustNotice } from "../workspace-trust/ProjectTrustNotice";
import { PanelAppInstallReviewDialog } from "./PanelAppInstallReviewDialog";
import { PanelAppCapabilities } from "./PanelAppCapabilities";
import { PanelStartupSettings } from "../panels/PanelStartupSettings";
import { guardPanelActivation } from "../panels/usePanelComposition";
import { ProjectConsoleSettings } from "../panels/PanelConsoleDefault";
import { getPanelAppPermissionCopy } from "./panelAppPermissions";
import { PanelAppVersionsDialog } from "./PanelAppVersionsDialog";
import { usePanelAppUpdates } from "./usePanelAppUpdates";
import {
  bindingBusyKey,
  computeProjectBindings,
  type ProjectSettingsMap,
} from "./panelAppBindings";
import {
  OFFICIAL_PANEL_APP_REPOSITORY,
  recommendedPanelApps,
  recommendedPanelSource,
  type RecommendedPanelApp,
} from "./panelAppRecommendations";

interface Props {
  cwd: string;
  activeProjectPath: string | null;
  query: string;
}

type PanelAppReviewState = { projectPath: string; installedPermissions?: readonly string[] } & (
  | {
      mode: "install";
      source: PanelAppSourceInput;
      preview: PanelAppPreview;
      installedVersion?: string;
    }
  | {
      mode: "update";
      appId: string;
      rowId: string;
      installedVersion: string;
      preview: PanelAppPreview;
    }
);

export function nextPanelAppBindings(value: unknown, appId: string, bound: boolean): string[] {
  const bindings = new Set(
    Array.isArray(value)
      ? value.filter((candidate): candidate is string => typeof candidate === "string")
      : [],
  );
  if (bound) bindings.add(appId);
  else bindings.delete(appId);
  return [...bindings].sort();
}

const MAX_BINDING_BATCH = 64;

/** One host read per batch shares package verification across projects. */
export async function readProjectBindings(
  paths: readonly string[],
): Promise<Array<PanelAppBindingState[] | null>> {
  const single = async (path: string) => {
    try {
      return await window.codeshell.getPanelAppBindings(path);
    } catch {
      return null;
    }
  };
  const batch = window.codeshell.getPanelAppBindingsForProjects;
  if (!batch) return Promise.all(paths.map(single));
  const chunks: string[][] = [];
  for (let offset = 0; offset < paths.length; offset += MAX_BINDING_BATCH)
    chunks.push(paths.slice(offset, offset + MAX_BINDING_BATCH));
  const results = await Promise.all(
    chunks.map(async (chunk) => {
      try {
        return await batch(chunk);
      } catch {
        // An older or failing host still answers per project.
        return Promise.all(chunk.map(single));
      }
    }),
  );
  return results.flat();
}

function RecommendedPanelIcon({ icon }: { icon: RecommendedPanelApp["icon"] }) {
  const className = "h-4 w-4";
  if (icon === "download") return <Download className={className} aria-hidden="true" />;
  if (icon === "palette") return <Palette className={className} aria-hidden="true" />;
  if (icon === "briefcase") return <Briefcase className={className} aria-hidden="true" />;
  return <LineChart className={className} aria-hidden="true" />;
}

/** Desktop Panel Apps with optional sandboxed Agent tools and bundled Skills. */
export function PanelsTab({ cwd, activeProjectPath, query }: Props) {
  const { t, lang } = useT();
  const [listing, setListing] = useState<{
    cwd: string;
    lang: string;
    apps: PanelAppExtensionSummary[];
  }>();
  const apps = listing?.cwd === cwd && listing.lang === lang ? listing.apps : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<{
    appId: string;
    message: string;
    /** Open instances and work that hold the update; offered for a forced retry. */
    blockers?: PanelAppChangeBlocker[];
    retry?: { cwd: string; reviewToken: string; name: string };
  } | null>(null);
  const sessionTitles = useSessionTitles();
  const updateRequestRef = useRef<object | null>(null);
  const [installBusy, setInstallBusy] = useState<"dir" | "zip" | "git" | null>(null);
  const [gitOpen, setGitOpen] = useState(false);
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitSubdir, setGitSubdir] = useState("");
  const [gitAdvancedOpen, setGitAdvancedOpen] = useState(false);
  const [gitBusyTarget, setGitBusyTarget] = useState<string | null>(null);
  const [gitDiscovery, setGitDiscovery] = useState<GitPanelAppDiscovery | null>(null);
  const [review, setReview] = useState<PanelAppReviewState | null>(null);
  const [versions, setVersions] = useState<{
    projectPath: string;
    appId: string;
    revision: string;
  } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [projects, setProjects] = useState<TrackedProject[]>(() => loadProjects());
  const [projectBindings, setProjectBindings] = useState<
    Record<string, PanelAppBindingState[] | null>
  >({});
  const projectSettings: ProjectSettingsMap = Object.fromEntries(
    Object.entries(projectBindings).map(([path, states]) => [
      path,
      states
        ? { panelAppBindings: states.filter((app) => app.bound).map((app) => app.appId) }
        : null,
    ]),
  );
  const [globalDisabled, setGlobalDisabled] = useState<ReadonlySet<string>>(() => new Set());
  const [bindingBusy, setBindingBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const confirm = useConfirm();
  const alert = useAlert();
  const toast = useToast();
  const targetRef = useRef({ cwd, activeProjectPath });
  targetRef.current = { cwd, activeProjectPath };
  useEffect(() => {
    updateRequestRef.current = null;
    setReview(null);
    setVersions(null);
    setUpdateError(null);
    setCheckingUpdate(null);
    setBusy(null);
  }, [cwd, activeProjectPath]);
  useEffect(
    () => () => {
      updateRequestRef.current = null;
    },
    [],
  );
  const updates = usePanelAppUpdates(apps, cwd);
  const invalidateUpdates = updates.invalidate;

  useEffect(() => {
    return window.codeshell.onPanelAppsChanged?.(() => {
      invalidateUpdates();
      setReloadKey((key) => key + 1);
    });
  }, [invalidateUpdates]);

  // Tag each result with its original project. Never render a previous
  // project's console choices during the first frame after a project switch.
  useEffect(() => {
    let alive = true;
    window.codeshell
      .listPanelAppExtensions(cwd, lang)
      .then((next) => {
        if (alive) setListing({ cwd, lang, apps: next });
      })
      .catch((cause) => {
        if (!alive) return;
        setListing({ cwd, lang, apps: [] });
        setError(String((cause as Error)?.message ?? cause));
      });
    return () => {
      alive = false;
    };
  }, [cwd, lang, reloadKey]);

  // Each row carries the Host revision it displayed. A click must not obtain a
  // fresh revision silently and overwrite a phone's intervening change.
  useEffect(() => {
    let alive = true;
    const tracked = loadProjects();
    const paths = [
      ...new Set([
        ...tracked.map((project) => project.path),
        ...(activeProjectPath ? [activeProjectPath] : []),
      ]),
    ];
    setProjects(tracked);
    void readProjectBindings(paths).then((states) => {
      if (!alive) return;
      setProjectBindings(Object.fromEntries(paths.map((path, index) => [path, states[index]])));
      setGlobalDisabled(
        new Set(
          states.flatMap(
            (items) => items?.filter((app) => app.globalDisabled).map((app) => app.appId) ?? [],
          ),
        ),
      );
    });
    return () => {
      alive = false;
    };
  }, [reloadKey, activeProjectPath]);

  const setProjectBinding = useCallback(
    async (appId: string, projectPath: string, bound: boolean) => {
      setBindingBusy(bindingBusyKey(appId, projectPath));
      setError(null);
      try {
        const state = projectBindings[projectPath]?.find((app) => app.appId === appId);
        if (!state) throw new Error(t("ext.panels.bindingChanged"));
        const next = await window.codeshell.setPanelAppProjectBinding(
          projectPath,
          appId,
          bound,
          state.revision,
        );
        if (!next.ok) throw new Error(panelChangeErrorMessage(next));
        setProjectBindings((current) => ({ ...current, [projectPath]: next.bindings }));
        return true;
      } catch (cause) {
        setError(String((cause as Error)?.message ?? cause));
        return false;
      } finally {
        setBindingBusy(null);
      }
    },
    [projectBindings, t],
  );

  const pickAndReview = async (kind: "dir" | "zip") => {
    setError(null);
    if (!activeProjectPath) {
      setError(t("ext.panels.projectRequired"));
      return;
    }
    const projectPath = activeProjectPath;
    const picked = await window.codeshell.pickPanelAppSource(kind);
    if (!picked) return;
    setInstallBusy(kind);
    try {
      const source: PanelAppSourceInput = {
        kind: picked.kind,
        path: picked.path,
      };
      const result = await window.codeshell.previewLocalPanelApp(source, projectPath);
      if (targetRef.current.activeProjectPath !== projectPath) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setReview({
        mode: "install",
        projectPath,
        source,
        preview: result.preview,
        installedVersion: result.installedVersion,
        installedPermissions: result.installedPermissions,
      });
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause));
    } finally {
      setInstallBusy(null);
    }
  };

  const reviewGitCandidate = async (source: GitPanelAppSourceInput) => {
    if (!activeProjectPath) {
      setError(t("ext.panels.projectRequired"));
      return;
    }
    const projectPath = activeProjectPath;
    setGitBusyTarget(source.subdir ?? source.url);
    setInstallBusy("git");
    setError(null);
    try {
      const result = await window.codeshell.previewLocalPanelApp(source, projectPath);
      if (targetRef.current.activeProjectPath !== projectPath) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setReview({
        mode: "install",
        projectPath,
        source,
        preview: result.preview,
        installedVersion: result.installedVersion,
        installedPermissions: result.installedPermissions,
      });
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause));
    } finally {
      setGitBusyTarget(null);
      setInstallBusy(null);
    }
  };

  const discoverGitSource = async (source: GitPanelAppSourceInput) => {
    if (!activeProjectPath) {
      setError(t("ext.panels.projectRequired"));
      return;
    }
    setGitBusyTarget("discovery");
    setInstallBusy("git");
    setError(null);
    setGitDiscovery(null);
    try {
      const result = await window.codeshell.discoverGitPanelApps(source);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setGitDiscovery(result.discovery);
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause));
    } finally {
      setGitBusyTarget(null);
      setInstallBusy(null);
    }
  };

  const discoverGit = async () => {
    if (!gitUrl.trim()) {
      setError(t("ext.panels.githubUrlRequired"));
      return;
    }
    await discoverGitSource({
      kind: "git",
      url: gitUrl.trim(),
      ...(gitRef.trim() ? { ref: gitRef.trim() } : {}),
      ...(gitSubdir.trim() ? { subdir: gitSubdir.trim() } : {}),
    });
  };

  const browseOfficialPanels = async () => {
    setGitOpen(true);
    setGitAdvancedOpen(false);
    setGitUrl(OFFICIAL_PANEL_APP_REPOSITORY);
    setGitRef("");
    setGitSubdir("");
    await discoverGitSource({ kind: "git", url: OFFICIAL_PANEL_APP_REPOSITORY });
  };

  /** Closes what holds a refused update in that project, then applies the same review. */
  const forceUpdate = async () => {
    const failure = updateError;
    if (!failure?.retry || updateRequestRef.current) return;
    const accepted = await confirm({
      title: t("ext.panels.forceUpdateTitle"),
      message: t("ext.panels.forceUpdateConfirm", { name: failure.retry.name }),
      confirmLabel: t("ext.panels.forceUpdateConfirmLabel"),
    });
    if (!accepted) return;
    const request = {};
    updateRequestRef.current = request;
    setBusy(failure.appId);
    try {
      const result = await window.codeshell.installPanelAppUpdate({
        id: failure.appId,
        cwd: failure.retry.cwd,
        reviewToken: failure.retry.reviewToken,
        force: true,
      });
      if (updateRequestRef.current !== request) return;
      if (!result.ok) {
        setUpdateError({
          appId: failure.appId,
          message: result.error,
          ...(result.blockers?.length ? { blockers: result.blockers, retry: failure.retry } : {}),
        });
        return;
      }
      setUpdateError(null);
      invalidateUpdates();
      setReloadKey((key) => key + 1);
      toast({
        message: t("ext.panels.updatedToast", { name: failure.retry.name }),
        variant: "success",
      });
    } catch (cause) {
      if (updateRequestRef.current !== request) return;
      setUpdateError({ appId: failure.appId, message: String((cause as Error)?.message ?? cause) });
    } finally {
      if (updateRequestRef.current === request) {
        updateRequestRef.current = null;
        setBusy(null);
      }
    }
  };
  /** One line per open tab (whatever work it holds), then Host work by kind. */
  const blockerLines = (blockers: PanelAppChangeBlocker[]): string[] => {
    const lines = new Map<string, string>();
    for (const blocker of blockers) {
      if (blocker.tabId || blocker.bucket) {
        const session = blocker.sessionId
          ? sessionTitles.get(blocker.sessionId) || blocker.sessionId
          : undefined;
        lines.set(
          `tab:${blocker.bucket ?? ""}:${blocker.tabId ?? ""}`,
          session ? t("ext.panels.blockerSession", { session }) : t("ext.panels.blockerTab"),
        );
        continue;
      }
      const line =
        blocker.kind === "tool-job"
          ? t("ext.panels.blockerJob", { name: blocker.label ?? "" }).trim()
          : blocker.kind === "agent-task"
            ? t("ext.panels.blockerAgentTask")
            : blocker.kind === "service"
              ? t("ext.panels.blockerService", { name: blocker.label ?? "" }).trim()
              : blocker.kind === "automation"
                ? t("ext.panels.blockerAutomation")
                : blocker.kind === "process"
                  ? t("ext.panels.blockerProcess")
                  : t("ext.panels.blockerTab");
      lines.set(`${blocker.kind}:${line}`, line);
    }
    return [...lines.values()];
  };

  const installReviewed = async () => {
    if (!review) return;
    const { preview } = review;
    if (review.mode === "update") {
      if (updateRequestRef.current) return;
      const request = {};
      updateRequestRef.current = request;
      const projectPath = review.projectPath;
      const activeProject = activeProjectPath;
      const isCurrent = () =>
        updateRequestRef.current === request &&
        targetRef.current.cwd === projectPath &&
        targetRef.current.activeProjectPath === activeProject;
      setBusy(review.rowId);
      setUpdateError(null);
      try {
        const result = await window.codeshell.installPanelAppUpdate({
          id: review.appId,
          cwd: review.projectPath,
          reviewToken: preview.reviewToken,
        });
        if (!isCurrent()) return;
        if (!result.ok) {
          setReview(null);
          setUpdateError({
            appId: review.appId,
            message: result.error,
            ...(result.blockers?.length
              ? {
                  blockers: result.blockers,
                  retry: {
                    cwd: projectPath,
                    reviewToken: preview.reviewToken,
                    name: preview.title.default,
                  },
                }
              : {}),
          });
          return;
        }
        setReview(null);
        invalidateUpdates();
        setReloadKey((key) => key + 1);
        toast({
          message: t("ext.panels.updatedToast", { name: preview.title.default }),
          variant: "success",
        });
      } catch (cause) {
        if (!isCurrent()) return;
        setReview(null);
        setUpdateError({
          appId: review.appId,
          message: String((cause as Error)?.message ?? cause),
        });
      } finally {
        if (isCurrent()) {
          updateRequestRef.current = null;
          setBusy(null);
        }
      }
      return;
    }

    const bindingProjectPath = review.projectPath;
    const { source } = review;
    let overwrite = false;
    if (preview.alreadyInstalled) {
      overwrite = await confirm({
        title: t("ext.panels.overwriteTitle"),
        message: t("ext.panels.overwriteConfirm", { name: preview.title.default }),
        confirmLabel: t("ext.panels.overwriteConfirmLabel"),
      });
      if (!overwrite) return;
    }
    setInstallBusy(preview.source.kind);
    setError(null);
    try {
      let result = await window.codeshell.installLocalPanelApp({
        cwd: bindingProjectPath,
        source,
        reviewToken: preview.reviewToken,
        overwrite,
      });
      if (!result.ok && result.alreadyInstalled && !overwrite) {
        const approved = await confirm({
          title: t("ext.panels.overwriteTitle"),
          message: t("ext.panels.overwriteConfirm", { name: preview.title.default }),
          confirmLabel: t("ext.panels.overwriteConfirmLabel"),
        });
        if (!approved) return;
        result = await window.codeshell.installLocalPanelApp({
          cwd: bindingProjectPath,
          source,
          reviewToken: preview.reviewToken,
          overwrite: true,
        });
      }
      if (!result.ok) {
        setReview(null);
        setError(result.error);
        return;
      }
      // Reveal the project list once so the user sees which project it bound to.
      setExpanded((current) => new Set(current).add(preview.id));
      setReview(null);
      if (source.kind === "git") setGitOpen(false);
      if (source.kind === "git") setGitDiscovery(null);
      invalidateUpdates();
      setReloadKey((key) => key + 1);
      toast({
        message: t("ext.panels.installedAndBoundToast", {
          name: preview.title.default,
          project: bindingProjectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? bindingProjectPath,
        }),
        variant: "success",
      });
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause));
    } finally {
      setInstallBusy(null);
    }
  };

  const reviewUpdate = async (app: PanelAppExtensionSummary) => {
    if (updateRequestRef.current || busy !== null || installBusy !== null) return;
    const request = {};
    updateRequestRef.current = request;
    const activeProject = activeProjectPath;
    const isCurrent = () =>
      updateRequestRef.current === request &&
      targetRef.current.cwd === cwd &&
      targetRef.current.activeProjectPath === activeProject;
    setBusy(app.id);
    setCheckingUpdate(app.id);
    setUpdateError(null);
    try {
      if (!cwd || !app.bindingRevision) throw new Error(t("ext.panels.bindingChanged"));
      const result = await window.codeshell.previewPanelAppUpdate(
        app.appId,
        cwd,
        app.bindingRevision,
      );
      if (!isCurrent()) return;
      if (!result.ok) {
        setUpdateError({ appId: app.appId, message: result.error });
        return;
      }
      setReview({
        mode: "update",
        projectPath: cwd,
        appId: app.appId,
        rowId: app.id,
        installedVersion: result.installedVersion ?? app.version,
        installedPermissions: result.installedPermissions,
        preview: result.preview,
      });
    } catch (cause) {
      if (isCurrent()) {
        setUpdateError({
          appId: app.appId,
          message: String((cause as Error)?.message ?? cause),
        });
      }
    } finally {
      if (isCurrent()) {
        updateRequestRef.current = null;
        setCheckingUpdate(null);
        setBusy(null);
      }
    }
  };

  const uninstall = async (app: PanelAppExtensionSummary) => {
    const approved = await confirm({
      title: t("ext.panels.uninstallTitle"),
      message: t("ext.panels.uninstallConfirm", { name: app.title }),
      confirmLabel: t("ext.common.uninstall"),
      destructive: true,
    });
    if (!approved) return;
    setBusy(app.id);
    try {
      const result = await window.codeshell.uninstallPanelApp(
        app.appId,
        activeProjectPath ?? undefined,
      );
      if (!result.ok) throw new Error(panelChangeErrorMessage(result));
      invalidateUpdates();
      setReloadKey((key) => key + 1);
    } catch (cause) {
      void alert({
        title: t("ext.panels.uninstallFailedTitle"),
        message: String((cause as Error)?.message ?? cause),
      });
    } finally {
      setBusy(null);
    }
  };

  const needle = query.trim().toLowerCase();
  const rows = (apps ?? []).filter(
    (app) =>
      !needle ||
      [
        app.title,
        app.appId,
        app.version,
        app.description ?? "",
        app.updateSource.label,
        ...app.permissions,
        ...(app.agent?.tools.map((tool) => tool.name) ?? []),
      ].some((value) => value.toLowerCase().includes(needle)),
  );
  const faults = activeProjectPath
    ? (projectBindings[activeProjectPath] ?? []).filter((app) => app.unavailable)
    : [];
  const installedAppIds = new Set([
    ...(apps ?? []).map((app) => app.appId),
    ...faults.map((app) => app.appId),
  ]);

  const bindingsByApp = useMemo(() => {
    const map = new Map<string, ReturnType<typeof computeProjectBindings>>();
    for (const app of apps ?? []) {
      map.set(
        app.appId,
        computeProjectBindings(projects, projectSettings, app.appId, globalDisabled),
      );
    }
    return map;
  }, [apps, projects, projectSettings, globalDisabled]);

  return (
    <div
      className="space-y-3"
      onKeyDownCapture={guardPanelActivation}
      onKeyUpCapture={guardPanelActivation}
    >
      {versions && (
        <PanelAppVersionsDialog
          key={`${versions.projectPath}:${versions.appId}:${versions.revision}`}
          {...versions}
          onClose={() => setVersions(null)}
          onChanged={() => {
            invalidateUpdates();
            setReloadKey((key) => key + 1);
          }}
        />
      )}
      {review && (
        <PanelAppInstallReviewDialog
          preview={review.preview}
          projectLabel={
            projects.find((project) => project.path === review.projectPath)?.name ??
            review.projectPath
          }
          action={review.mode}
          installedVersion={review.installedVersion}
          installedPermissions={review.installedPermissions}
          busy={installBusy !== null || (review.mode === "update" && busy === review.rowId)}
          onCancel={() => setReview(null)}
          onInstall={() => void installReviewed()}
        />
      )}

      <div className="rounded-xl border bg-card p-4">
        {/* Each app card owns its own per-project list, so the only thing left
            to say up here is that installing needs a trusted project to bind into. */}
        {activeProjectPath ? (
          <ProjectTrustNotice projectPath={activeProjectPath} className="mb-3" />
        ) : (
          <div className="mb-3 flex items-start gap-3 rounded-lg border border-status-warn/30 bg-status-warn/5 px-3 py-2.5">
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-status-warn"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">
                {t("ext.panels.noBindingProject")}
              </div>
              <div className="mt-0.5 text-xs leading-5 text-muted-foreground">
                {t("ext.panels.noBindingProjectDesc")}
              </div>
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Code2 className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-[220px] flex-1">
            <div className="text-sm font-semibold text-foreground">
              {t("ext.panels.installTitle")}
            </div>
            <div className="text-xs text-muted-foreground">{t("ext.panels.installDesc")}</div>
          </div>
          <Button
            size="sm"
            className="gap-1.5"
            disabled={installBusy !== null || !activeProjectPath}
            onClick={() => void pickAndReview("dir")}
          >
            {installBusy === "dir" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderPlus className="h-3.5 w-3.5" />
            )}
            {t("ext.panels.fromDir")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={installBusy !== null || !activeProjectPath}
            onClick={() => void pickAndReview("zip")}
          >
            {installBusy === "zip" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FileArchive className="h-3.5 w-3.5" />
            )}
            {t("ext.panels.fromZip")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={installBusy !== null || !activeProjectPath}
            onClick={() => setGitOpen((open) => !open)}
          >
            <Github className="h-3.5 w-3.5" aria-hidden="true" />
            {t("ext.panels.fromGithub")}
          </Button>
        </div>

        <div className="mt-4 border-t pt-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                {t("ext.panels.recommendedTitle")}
                <Badge variant="secondary" className="text-[10px]">
                  {t("ext.panels.recommendedOfficial")}
                </Badge>
              </div>
              <div className="mt-0.5 text-xs leading-5 text-muted-foreground">
                {t("ext.panels.recommendedDesc")}
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs"
              disabled={installBusy !== null || !activeProjectPath}
              onClick={() => void browseOfficialPanels()}
            >
              {gitBusyTarget === "discovery" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Github className="h-3.5 w-3.5" />
              )}
              {t("ext.panels.recommendedBrowseAll")}
            </Button>
          </div>
          <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            {recommendedPanelApps.map((recommendation) => {
              const installed = installedAppIds.has(recommendation.id);
              const reviewing = gitBusyTarget === recommendation.subdir;
              return (
                <button
                  key={recommendation.id}
                  type="button"
                  className="group flex min-h-[112px] min-w-0 flex-col rounded-lg border bg-background p-3 text-left transition-colors hover:border-primary/50 hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={installBusy !== null || !activeProjectPath || installed}
                  onClick={() => void reviewGitCandidate(recommendedPanelSource(recommendation))}
                >
                  <span className="flex w-full items-start gap-2.5">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                      <RecommendedPanelIcon icon={recommendation.icon} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {t(`ext.panels.recommendedApps.${recommendation.i18nKey}.title`)}
                      </span>
                      <span className="mt-0.5 line-clamp-2 block text-xs leading-5 text-muted-foreground">
                        {t(`ext.panels.recommendedApps.${recommendation.i18nKey}.description`)}
                      </span>
                    </span>
                  </span>
                  <span className="mt-auto flex w-full items-center justify-between pt-2 text-xs font-medium text-primary">
                    <span>
                      {installed
                        ? t("ext.panels.recommendedInstalled")
                        : reviewing
                          ? t("ext.panels.recommendedLoading")
                          : t("ext.panels.recommendedReview")}
                    </span>
                    {reviewing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : installed ? (
                      <Badge variant="success" className="text-[10px]">
                        {t("ext.panels.recommendedInstalled")}
                      </Badge>
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {gitOpen && (
          <form
            className="mt-3 space-y-2 rounded-lg border bg-muted/15 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void discoverGit();
            }}
          >
            <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <label className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t("ext.panels.githubUrl")}
                </span>
                <Input
                  value={gitUrl}
                  placeholder={t("ext.panels.githubUrlPlaceholder")}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setGitUrl(event.target.value);
                    setGitDiscovery(null);
                  }}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                className="w-full gap-1.5 sm:w-auto"
                disabled={installBusy !== null}
              >
                {gitBusyTarget === "discovery" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Github className="h-3.5 w-3.5" />
                )}
                {t("ext.panels.discoverGithub")}
              </Button>
            </div>
            <div className="text-xs leading-5 text-muted-foreground">
              {t("ext.panels.githubHint")}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
              onClick={() => setGitAdvancedOpen((open) => !open)}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              {t("ext.panels.githubAdvanced")}
              {gitAdvancedOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </Button>
            {gitAdvancedOpen && (
              <div className="grid gap-2 rounded-md border bg-background/60 p-2 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    {t("ext.panels.githubRef")}
                  </span>
                  <Input
                    value={gitRef}
                    placeholder="main"
                    onChange={(event) => {
                      setGitRef(event.target.value);
                      setGitDiscovery(null);
                    }}
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    {t("ext.panels.githubSubdir")}
                  </span>
                  <Input
                    value={gitSubdir}
                    placeholder="apps/design-studio"
                    onChange={(event) => {
                      setGitSubdir(event.target.value);
                      setGitDiscovery(null);
                    }}
                  />
                </label>
              </div>
            )}
            {gitDiscovery && (
              <div className="space-y-2 border-t pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium text-foreground">
                    {t("ext.panels.githubDiscovered", {
                      count: gitDiscovery.panels.length,
                    })}
                  </div>
                  {gitDiscovery.issues.length > 0 && (
                    <div className="text-xs text-status-warn">
                      {t("ext.panels.githubInvalid", {
                        count: gitDiscovery.issues.length,
                      })}
                    </div>
                  )}
                </div>
                <div className="grid gap-2 md:grid-cols-2">
                  {gitDiscovery.panels.map((candidate) => {
                    const title =
                      (lang === "zh" ? candidate.title["zh-CN"] : candidate.title.en) ??
                      candidate.title.default;
                    return (
                      <button
                        key={`${candidate.id}:${candidate.subdir}`}
                        type="button"
                        className="flex min-w-0 items-start gap-3 rounded-lg border bg-background px-3 py-2.5 text-left transition-colors hover:border-primary/50 hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-60"
                        disabled={installBusy !== null}
                        onClick={() => void reviewGitCandidate(candidate.source)}
                      >
                        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                          {gitBusyTarget === candidate.subdir ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <PanelTop className="h-4 w-4" aria-hidden="true" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">
                              {title}
                            </span>
                            <Badge variant="outline" className="shrink-0 text-[10px]">
                              v{candidate.version}
                            </Badge>
                          </span>
                          <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
                            {candidate.subdir}
                          </span>
                          {candidate.description && (
                            <span className="mt-1 line-clamp-2 block text-xs leading-5 text-muted-foreground">
                              {candidate.description}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </form>
        )}
        <div className="mt-3 grid gap-2 border-t pt-3 text-xs text-muted-foreground sm:grid-cols-3">
          {[
            t("ext.panels.addStepManifest"),
            t("ext.panels.addStepApp"),
            t("ext.panels.addStepPick"),
          ].map((step, index) => (
            <div key={step} className="flex items-start gap-2">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-foreground">
                {index + 1}
              </span>
              <span>{step}</span>
            </div>
          ))}
        </div>
        <div className="mt-2 text-xs text-muted-foreground">{t("ext.panels.developerHint")}</div>
        {error && (
          <div className="mt-3 rounded-md border border-status-err/30 bg-status-err/5 px-3 py-2 text-xs text-status-err">
            {error}
          </div>
        )}
      </div>

      {activeProjectPath &&
        (projectBindings[activeProjectPath] ?? [])
          .filter((app) => app.unavailable && app.appId.toLowerCase().includes(query.toLowerCase()))
          .map((app) => (
            <section
              key={app.appId}
              className="space-y-2 rounded-lg border p-3"
              aria-label="需要修复的面板"
            >
              <strong className="break-all">{app.appId}</strong>
              <p className="text-sm">
                项目记录版本：{app.version}。安装包缺失或无法校验，面板暂不可用。
              </p>
              <p className="text-sm text-muted-foreground">
                项目数据和任务记录仍保留。可检查宿主保留的版本，审阅权限后恢复。
              </p>
              <Button
                variant="outline"
                disabled={!!busy || !app.bound}
                onClick={() =>
                  setVersions({
                    projectPath: activeProjectPath,
                    appId: app.appId,
                    revision: app.revision,
                  })
                }
              >
                检查可用版本
              </Button>
            </section>
          ))}

      {activeProjectPath && activeProjectPath === cwd && apps && (
        <ProjectConsoleSettings
          key={cwd}
          projectPath={cwd}
          choices={apps.flatMap((app) =>
            app.enabled && app.projectBound && app.hasConsole && app.packageDigest
              ? [
                  {
                    appId: app.appId,
                    title: app.title,
                    version: app.version,
                    packageDigest: app.packageDigest,
                  },
                ]
              : [],
          )}
        />
      )}

      {apps && apps.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
            {t("ext.panels.installedCount", { count: apps.length })}
            {updates.availableCount > 0 && (
              <Badge variant="info">
                {t("ext.panels.updatesAvailableCount", { count: updates.availableCount })}
              </Badge>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs"
            disabled={updates.checking}
            onClick={() => updates.checkAll(true)}
          >
            <RefreshCw
              className={`h-3 w-3 ${updates.checking ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {updates.checking ? t("ext.panels.checkingVersions") : t("ext.panels.checkUpdates")}
          </Button>
        </div>
      )}

      {apps === null ? (
        <div className="p-4 text-sm text-muted-foreground">{t("ext.common.loading")}</div>
      ) : apps.length === 0 && faults.length > 0 ? null : apps.length === 0 ? (
        <div className="rounded-xl border border-dashed p-8 text-center">
          <PanelTop className="mx-auto h-8 w-8 text-muted-foreground" aria-hidden="true" />
          <div className="mt-3 text-sm font-medium text-foreground">{t("ext.panels.empty")}</div>
          <div className="mt-1 text-xs text-muted-foreground">{t("ext.panels.emptyDesc")}</div>
        </div>
      ) : rows.length === 0 ? (
        <div className="p-4 text-sm text-muted-foreground">{t("ext.panels.noMatch")}</div>
      ) : (
        <ul className="space-y-2">
          {rows.map((app) => (
            <li key={app.id} className="flex items-start gap-3 rounded-lg border bg-card p-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
                <PanelTop className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium text-foreground">{app.title}</span>
                  <Badge
                    variant={
                      (bindingsByApp.get(app.appId)?.boundCount ?? 0) > 0 ? "success" : "secondary"
                    }
                  >
                    {(bindingsByApp.get(app.appId)?.boundCount ?? 0) > 0
                      ? t("ext.panels.boundAndEnabled")
                      : t("ext.panels.notBound")}
                  </Badge>
                  <Badge variant="outline">
                    {updates.results[app.appId]?.status === "update-available"
                      ? `v${app.version} → v${updates.results[app.appId].latestVersion}`
                      : `v${app.version}`}
                  </Badge>
                  {updates.results[app.appId]?.status === "update-available" && (
                    <Badge variant="info">{t("ext.panels.updateAvailable")}</Badge>
                  )}
                </div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">{app.appId}</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge variant="outline">
                    {t(`ext.panels.sourceKinds.${app.updateSource.kind}`)}
                  </Badge>
                  <span>
                    {t("ext.panels.updateSource")}:{" "}
                    {app.updateSource.label || t("ext.panels.unknownSource")}
                  </span>
                  {!app.updateSource.available && (
                    <Badge variant="outline">{t("ext.panels.sourceUnavailable")}</Badge>
                  )}
                </div>
                <div className="mt-1 text-xs text-muted-foreground" aria-live="polite">
                  {(() => {
                    const result = updates.results[app.appId];
                    if (updates.checkingIds.has(app.appId) && !result) {
                      return t("ext.panels.checkingVersions");
                    }
                    if (!result || result.status === "update-available") return null;
                    if (result.status === "up-to-date") {
                      return (
                        <Badge variant="success" className="gap-1.5">
                          <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                          {t("ext.panels.upToDate")}
                        </Badge>
                      );
                    }
                    if (result.status === "source-older") {
                      return t("ext.panels.sourceOlder", { version: result.latestVersion ?? "?" });
                    }
                    if (result.status === "unsupported") {
                      return t(
                        result.sourceKind === "git"
                          ? "ext.panels.updateCheckUnsupported"
                          : "ext.panels.localSourceUpdateHint",
                      );
                    }
                    return (
                      <span className="text-status-warn" title={result.message}>
                        {t("ext.panels.updateCheckFailed")}
                      </span>
                    );
                  })()}
                </div>
                {app.description && (
                  <div className="mt-1 text-xs text-muted-foreground">{app.description}</div>
                )}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {app.permissions.length === 0 ? (
                    <Badge variant="outline">{t("ext.panels.noPermissions")}</Badge>
                  ) : (
                    app.permissions.map((permission) => (
                      <Badge key={permission} variant="outline">
                        {getPanelAppPermissionCopy(permission, t).label}
                      </Badge>
                    ))
                  )}
                  {app.singleton && <Badge variant="outline">{t("ext.panels.singleton")}</Badge>}
                  {(app.agent?.tools.length ?? 0) > 0 && (
                    <Badge variant="info">
                      {t("ext.panels.agentToolsCount", { count: app.agent!.tools.length })}
                    </Badge>
                  )}
                  {(app.agent?.skills.length ?? 0) > 0 && (
                    <Badge variant="info">
                      {t("ext.panels.agentSkillsCount", { count: app.agent!.skills.length })}
                    </Badge>
                  )}
                </div>
                <PanelAppCapabilities
                  key={`${cwd}:${app.id}:${app.revision}`}
                  permissions={app.permissions}
                  agent={app.agent}
                  nativeEntries={app.nativeEntries}
                />
                {activeProjectPath &&
                  activeProjectPath === cwd &&
                  app.enabled &&
                  app.projectBound && (
                    <PanelStartupSettings
                      projectPath={cwd}
                      appId={app.appId}
                      revision={app.revision}
                      title={app.title}
                      supportsPreload={app.supportsPreload}
                      hasConsole={app.hasConsole}
                      packageDigest={app.packageDigest}
                      version={app.version}
                      services={Object.keys(app.backgroundServices ?? {})}
                    />
                  )}
                {(() => {
                  const summary = bindingsByApp.get(app.appId);
                  if (!summary) return null;
                  const open = expanded.has(app.appId);
                  return (
                    <div className="mt-3 border-t pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-medium text-foreground">
                          {summary.total === 0
                            ? t("ext.panels.bindingNoProjects")
                            : summary.boundCount === 0
                              ? t("ext.panels.bindingCountNone")
                              : t("ext.panels.bindingCount", {
                                  bound: summary.boundCount,
                                  total: summary.total,
                                })}
                        </span>
                        {summary.total > 0 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 gap-1 px-1.5 text-xs text-muted-foreground"
                            aria-expanded={open}
                            onClick={() =>
                              setExpanded((current) => {
                                const next = new Set(current);
                                if (next.has(app.appId)) next.delete(app.appId);
                                else next.add(app.appId);
                                return next;
                              })
                            }
                          >
                            {open ? (
                              <ChevronDown className="h-3 w-3" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="h-3 w-3" aria-hidden="true" />
                            )}
                            {open ? t("ext.panels.bindingCollapse") : t("ext.panels.bindingExpand")}
                          </Button>
                        )}
                      </div>
                      {open && summary.total > 0 && (
                        <ul
                          className="mt-2 divide-y rounded-lg border"
                          aria-label={t("ext.panels.bindingListAria", { title: app.title })}
                        >
                          {summary.rows.map((row) => {
                            const project = projects.find((item) => item.path === row.projectPath);
                            const rowBusy =
                              bindingBusy === bindingBusyKey(app.appId, row.projectPath);
                            return (
                              <li
                                key={row.projectPath}
                                className="flex items-center gap-2 px-2.5 py-2"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-xs font-medium text-foreground">
                                      {project ? projectLabel(project) : row.projectPath}
                                    </span>
                                    {row.projectPath === activeProjectPath && (
                                      <Badge variant="outline">
                                        {t("ext.panels.bindingCurrentProject")}
                                      </Badge>
                                    )}
                                    {row.vetoedByGlobalDenylist && (
                                      <Badge
                                        variant="secondary"
                                        title={t("ext.panels.bindingVetoedHint")}
                                      >
                                        {t("ext.panels.bindingVetoed")}
                                      </Badge>
                                    )}
                                    {row.unreadable && (
                                      <Badge variant="outline">
                                        {t("ext.panels.bindingUnreadable")}
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="truncate text-[11px] text-muted-foreground">
                                    {row.projectPath}
                                  </div>
                                </div>
                                {rowBusy ? (
                                  <Loader2
                                    className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground"
                                    aria-hidden="true"
                                  />
                                ) : null}
                                {row.bound && !row.unreadable && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={rowBusy}
                                    onClick={() => {
                                      const state = projectBindings[row.projectPath]?.find(
                                        (value) => value.appId === app.appId,
                                      );
                                      if (state)
                                        setVersions({
                                          projectPath: row.projectPath,
                                          appId: app.appId,
                                          revision: state.revision,
                                        });
                                    }}
                                  >
                                    项目版本
                                  </Button>
                                )}
                                <Switch
                                  checked={row.bound || row.vetoedByGlobalDenylist}
                                  disabled={
                                    rowBusy ||
                                    row.unreadable ||
                                    !projectBindings[row.projectPath]?.some(
                                      (state) => state.appId === app.appId,
                                    )
                                  }
                                  aria-label={t("ext.panels.bindingRowAria", {
                                    title: app.title,
                                    project: project ? projectLabel(project) : row.projectPath,
                                  })}
                                  onCheckedChange={(bound) =>
                                    void setProjectBinding(app.appId, row.projectPath, bound)
                                  }
                                />
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  );
                })()}
                <div className="mt-3 flex flex-wrap items-center gap-3 border-t pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={
                      busy !== null ||
                      checkingUpdate !== null ||
                      installBusy !== null ||
                      !activeProjectPath ||
                      !app.bindingRevision ||
                      !app.updateSource.available
                    }
                    title={
                      app.updateSource.available
                        ? t("ext.panels.updateFromSource")
                        : t("ext.panels.sourceUnavailableHint")
                    }
                    onClick={() => void reviewUpdate(app)}
                  >
                    {busy === app.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    )}
                    {checkingUpdate === app.id
                      ? t("ext.panels.checkingUpdate")
                      : updates.results[app.appId]?.status === "update-available"
                        ? t("ext.panels.updateToVersion", {
                            version: updates.results[app.appId].latestVersion ?? "?",
                          })
                        : t("ext.panels.updateFromSource")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="ml-auto h-7 gap-1 px-2 text-xs text-destructive"
                    disabled={busy !== null || checkingUpdate !== null || installBusy !== null}
                    onClick={() => void uninstall(app)}
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    {t("ext.common.uninstall")}
                  </Button>
                </div>
                {updateError?.appId === app.appId && (
                  <div
                    role="alert"
                    className="mt-2 rounded-md border border-status-err/30 bg-status-err/5 px-3 py-2 text-xs text-status-err"
                  >
                    {updateError.blockers?.length ? (
                      <>
                        <p>{t("ext.panels.updateBlockedBy")}</p>
                        <ul className="mt-1 list-disc pl-4">
                          {blockerLines(updateError.blockers).map((line) => (
                            <li key={line}>{line}</li>
                          ))}
                        </ul>
                        <Button
                          size="sm"
                          variant="outline"
                          className="mt-2"
                          disabled={busy === app.appId}
                          onClick={() => void forceUpdate()}
                        >
                          {t("ext.panels.forceUpdate")}
                        </Button>
                      </>
                    ) : (
                      updateError.message
                    )}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
