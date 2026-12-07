import { panelChangeErrorMessage } from "../../shared/panel-change-error";
/**
 * 能力总览 — unified, scope-aware capability view (spec §7.5).
 *
 * The Settings page owns the global/project scope picker. This section renders
 * exactly that selected scope's capability workspace, grouped by kind. Keeping
 * scope ownership at the page level prevents two contradictory scope pickers
 * from appearing in one settings screen.
 *
 *   - 用户(全局) scope → two-state Switch, writes the global settings key
 *     via setCapabilityEnabled(scope:"user").
 *   - 项目 scope       → three-state 继承/开/关 segmented control, writes the project's
 *     capabilityOverrides via setCapabilityOverride. "继承" deletes the key.
 *
 * Each row shows the effective value and flags "本项目覆盖" when the project
 * overrides the global baseline (descriptor.effectiveSource === "project").
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { CapabilityDescriptor } from "@cjhyy/code-shell-core";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  FolderGit2,
  Globe2,
  Layers,
  PanelTop,
  Plug,
  Puzzle,
  RotateCcw,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { cacheGet, cacheSet } from "./settingsCache";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PanelAppExtensionSummary } from "../../preload/types";
import { notifySettingsChanged } from "../settingsBus";
import {
  type CapabilityKind,
  groupCapabilities,
  isGroupCollapsed,
  showsPanelAppGroup,
  BROWSER_GROUP_ID,
  BROWSER_TOOL_IDS,
} from "./capabilitiesOverview";
import { useT } from "../i18n/I18nProvider";
import type { TFunction } from "../i18n/I18nProvider";
import { optionalProjectConfigurationTarget } from "../configurationTarget";
import { PanelAppCapabilities } from "../extensions/PanelAppCapabilities";

type ProjectState = "inherit" | "on" | "off";
type LucideIcon = React.ComponentType<{ size?: number; className?: string }>;

interface Props {
  scope: "user" | "project";
  projectPath: string | null;
  projectLabel?: string;
  /**
   * Click a capability row's info area → jump to that kind's dedicated detail
   * tab. The parent maps the kind to a settings module (mcp/skill/plugin/agent);
   * builtin has no detail tab, so its rows are not clickable.
   */
  onNavigateToKind?: (kind: CapabilityKind) => void;
}

export function capabilityCacheKey(scope: "user" | "project", projectPath: string | null): string {
  return `caps:${scope === "project" ? (projectPath ?? "") : ""}`;
}

const KIND_ICON: Record<CapabilityKind, LucideIcon> = {
  mcp: Plug,
  skill: Sparkles,
  plugin: Puzzle,
  agent: Bot,
  builtin: Wrench,
};

const PROJECT_STATE_ICON: Record<ProjectState, LucideIcon> = {
  inherit: RotateCcw,
  on: Check,
  off: X,
};

const KIND_LABEL_KEY: Record<CapabilityKind, string> = {
  mcp: "settingsX.capOverview.groupMcp",
  skill: "settingsX.capOverview.groupSkill",
  plugin: "settingsX.capOverview.groupPlugin",
  agent: "settingsX.capOverview.groupAgent",
  builtin: "settingsX.capOverview.groupBuiltin",
};

function kindLabel(t: TFunction, kind: CapabilityKind): string {
  return t(KIND_LABEL_KEY[kind] as Parameters<TFunction>[0]);
}

function metaText(t: TFunction, cap: CapabilityDescriptor): string {
  const parts: string[] = [];
  const count = cap.origin?.toolCount;
  if (typeof count === "number") parts.push(t("settingsX.capOverview.toolCount", { count }));
  if (cap.origin?.isReadOnly) parts.push(t("settingsX.capOverview.readOnly"));
  return parts.join(" · ");
}

function effectiveLabel(t: TFunction, cap: CapabilityDescriptor): string {
  return cap.enabled
    ? t("settingsX.capOverview.effectiveOn")
    : t("settingsX.capOverview.effectiveOff");
}

function baselineLabel(t: TFunction, cap: CapabilityDescriptor): string {
  return (cap.globalEnabled ?? cap.enabled)
    ? t("settingsX.capOverview.baselineOn")
    : t("settingsX.capOverview.baselineOff");
}

function projectStateLabel(t: TFunction, cap: CapabilityDescriptor): string {
  if (cap.projectOverride === "on") return t("settingsX.capOverview.projectOn");
  if (cap.projectOverride === "off") return t("settingsX.capOverview.projectOff");
  return t("settingsX.capOverview.projectInherit");
}

export function CapabilitiesOverviewSection({
  scope,
  projectPath,
  projectLabel,
  onNavigateToKind,
}: Props) {
  const { t, lang } = useT();
  const PROJECT_STATE_LABEL: Record<ProjectState, string> = {
    inherit: t("settingsX.capOverview.inherit"),
    on: t("settingsX.capOverview.on"),
    off: t("settingsX.capOverview.off"),
  };
  const cwd = scope === "project" ? (projectPath ?? "") : "";
  const configurationTarget = useMemo(
    () => (scope === "project" ? optionalProjectConfigurationTarget(projectPath) : null),
    [projectPath, scope],
  );
  const cacheKey = capabilityCacheKey(scope, projectPath);
  const activeCacheKeyRef = useRef(cacheKey);
  activeCacheKeyRef.current = cacheKey;
  // Seed from this exact scope's last-loaded snapshot so a remount renders
  // synchronously without ever showing another project's controls.
  const [caps, setCaps] = useState<CapabilityDescriptor[]>(
    () => cacheGet<CapabilityDescriptor[]>(cacheKey) ?? [],
  );
  const [loading, setLoading] = useState(() => cacheGet(cacheKey) === undefined);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  // Per-scope monotonic tokens: a slow earlier request for one scope cannot
  // invalidate or overwrite a newer request for another scope.
  const loadSeqByCacheKey = useRef(new Map<string, number>());
  // Kinds the user manually toggled away from their default collapse state.
  // Anything not in here falls back to isCollapsedByDefault (builtin folded).
  const [toggled, setToggled] = useState<Set<CapabilityKind>>(() => new Set());
  /**
   * Panel Apps are Desktop application state, not an agent capability, so they
   * are NOT part of CapabilityDescriptor / capabilityOverrides. They render as a
   * sibling group here and write the project's canonical `panelAppBindings`
   * directly — the same key the Extensions → Panel Apps list writes, so the two
   * entry points can never disagree.
   */
  const [panelApps, setPanelApps] = useState<PanelAppExtensionSummary[]>([]);
  const [panelAppsCollapsed, setPanelAppsCollapsed] = useState(false);
  const [savingPanelApp, setSavingPanelApp] = useState<string | null>(null);

  const toggleGroup = (kind: CapabilityKind) =>
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });

  const load = async () => {
    const requestCacheKey = cacheKey;
    const seq = (loadSeqByCacheKey.current.get(requestCacheKey) ?? 0) + 1;
    loadSeqByCacheKey.current.set(requestCacheKey, seq);
    setError(null);
    try {
      // Non-empty cwd → project overlay view; empty → user/global view.
      const next = await window.codeshell.listCapabilities(configurationTarget);
      // Panel Apps have no global baseline, so the group is project-scope only.
      // A failure here must not blank the capability list, which is the point
      // of this screen; the group just stays empty.
      const nextPanelApps = cwd
        ? await window.codeshell.listPanelAppExtensions(cwd, lang).catch(() => [])
        : [];
      cacheSet(requestCacheKey, next);
      if (
        seq !== loadSeqByCacheKey.current.get(requestCacheKey) ||
        activeCacheKeyRef.current !== requestCacheKey
      ) {
        return;
      }
      setCaps(next);
      setPanelApps(nextPanelApps);
    } catch (e) {
      if (
        seq !== loadSeqByCacheKey.current.get(requestCacheKey) ||
        activeCacheKeyRef.current !== requestCacheKey
      ) {
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      // First load drops the loading shell; later refreshes never re-raise it.
      if (
        seq === loadSeqByCacheKey.current.get(requestCacheKey) &&
        activeCacheKeyRef.current === requestCacheKey
      ) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    // A scope change must not leave the previous scope's toggles visible under
    // the new heading. Re-seed from the target cache or show its loading state.
    const cached = cacheGet<CapabilityDescriptor[]>(cacheKey);
    setCaps(cached ?? []);
    setPanelApps([]);
    setLoading(cached === undefined);
    setSavingId(null);
    setSavingPanelApp(null);
    const refresh = () => { void load(); };
    refresh();
    window.addEventListener("codeshell:settings-changed", refresh);
    return () => window.removeEventListener("codeshell:settings-changed", refresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey]);

  // The synthetic 浏览器 row fans a single toggle out to its three real tool
  // ids; a normal row targets just its own id.
  const idsFor = (cap: CapabilityDescriptor): string[] =>
    cap.id === BROWSER_GROUP_ID ? BROWSER_TOOL_IDS : [cap.id];

  const onUserToggle = async (cap: CapabilityDescriptor, next: boolean) => {
    const mutationCacheKey = cacheKey;
    const ids = idsFor(cap);
    const idSet = new Set(ids);
    const prev = caps;
    setCaps((cs) => cs.map((c) => (idSet.has(c.id) ? { ...c, enabled: next } : c)));
    setSavingId(cap.id);
    setError(null);
    try {
      for (const id of ids) {
        await window.codeshell.setCapabilityEnabled(null, id, next, { scope: "user" });
      }
    } catch (e) {
      if (activeCacheKeyRef.current === mutationCacheKey) {
        setCaps(prev);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (activeCacheKeyRef.current === mutationCacheKey) setSavingId(null);
    }
  };

  const onProjectState = async (cap: CapabilityDescriptor, state: "inherit" | "on" | "off") => {
    const mutationCacheKey = cacheKey;
    setSavingId(cap.id);
    setError(null);
    try {
      for (const id of idsFor(cap)) {
        if (!configurationTarget) throw new Error("project capability target is unavailable");
        await window.codeshell.setCapabilityOverride(configurationTarget, id, state);
      }
      // Re-fetch so the row's effective value / source reflects the new overlay.
      await load();
    } catch (e) {
      if (activeCacheKeyRef.current === mutationCacheKey) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (activeCacheKeyRef.current === mutationCacheKey) setSavingId(null);
    }
  };

  /**
   * Two-state, not the 继承/开/关 trio: a Panel App has no global baseline to
   * inherit, so an "inherit" position would carry no meaning. Same shape as
   * ConversationSettingsSection, which is also default-off + allowlist.
   */
  const onPanelAppToggle = async (app: PanelAppExtensionSummary, bound: boolean) => {
    if (!projectPath) return;
    const mutationCacheKey = cacheKey;
    setSavingPanelApp(app.appId);
    setError(null);
    try {
      if (!app.bindingRevision) throw new Error(t("ext.panels.bindingChanged"));
      const result = await window.codeshell.setPanelAppProjectBinding(
        projectPath,
        app.appId,
        bound,
        app.bindingRevision,
      );
      if (!result.ok) throw new Error(panelChangeErrorMessage(result));
      // Panel App bindings gate the dock and the agent tool surface, so main
      // must re-broadcast; listCapabilities alone would not do it.
      notifySettingsChanged();
      await load();
    } catch (e) {
      if (activeCacheKeyRef.current === mutationCacheKey) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (activeCacheKeyRef.current === mutationCacheKey) setSavingPanelApp(null);
    }
  };

  const groups = groupCapabilities(caps);
  const selectedProject = scope === "project";
  const summary = useMemo(() => {
    const enabled = caps.filter((c) => c.enabled).length;
    const overridden = caps.filter((c) => c.effectiveSource === "project").length;
    return { total: caps.length, enabled, overridden };
  }, [caps]);
  const selectedTitle = selectedProject
    ? (projectLabel ?? projectPath ?? t("settingsX.capOverview.projectConfig"))
    : t("settingsX.capOverview.userGlobal");
  const selectedSubtitle = selectedProject
    ? t("settingsX.capOverview.selectedProjectSubtitle")
    : t("settingsX.capOverview.selectedUserSubtitle");

  return (
    <section className="mb-6 flex flex-col gap-3">
      <div className="flex items-start gap-3 rounded-md border bg-card p-4">
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
          aria-hidden
        >
          <Layers size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("settingsX.capOverview.header")}
          </div>
          <h3 className="m-0 text-[0.95rem] font-semibold text-foreground">
            {t("settingsX.capOverview.title")}
          </h3>
          <p className="m-0 text-xs text-muted-foreground">{t("settingsX.capOverview.desc")}</p>
        </div>
      </div>
      {error && <p className="rounded-md bg-status-err/10 p-2 text-sm text-status-err">{error}</p>}

      <div className="min-h-[420px] rounded-md border p-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground"
              aria-hidden
            >
              {selectedProject ? <FolderGit2 size={16} /> : <Globe2 size={16} />}
            </span>
            <span className="min-w-0 flex flex-col">
              <strong>{selectedTitle}</strong>
              <span>{selectedSubtitle}</span>
              {selectedProject && projectPath ? (
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {projectPath}
                </span>
              ) : null}
            </span>
          </div>
          <div
            className="flex items-center gap-2 text-xs text-muted-foreground"
            aria-label={t("settingsX.capOverview.statsAria")}
          >
            <span>{t("settingsX.capOverview.statTotal", { count: summary.total })}</span>
            <span>{t("settingsX.capOverview.statEnabled", { count: summary.enabled })}</span>
            {selectedProject && (
              <span>
                {t("settingsX.capOverview.statOverridden", { count: summary.overridden })}
              </span>
            )}
          </div>
        </div>

        {loading && (
          <p className="m-0 text-xs text-muted-foreground">{t("settingsX.capOverview.loading")}</p>
        )}
        {/* In project scope the Panel Apps group renders below, so an empty
            capability list is not an empty screen. */}
        {!loading && groups.length === 0 && !showsPanelAppGroup(scope) && (
          <p className="m-0 text-xs text-muted-foreground">{t("settingsX.capOverview.none")}</p>
        )}
        {!loading &&
          groups.map((g) => {
            const collapsed = isGroupCollapsed(toggled, g.kind);
            return (
              <div className="border-b last:border-b-0" key={g.kind}>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-auto w-full justify-start gap-2 px-2 py-2 text-left text-sm"
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroup(g.kind)}
                >
                  <span className="text-muted-foreground" aria-hidden>
                    {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </span>
                  <span className="text-muted-foreground" aria-hidden>
                    {React.createElement(KIND_ICON[g.kind], { size: 15 })}
                  </span>
                  <span>{kindLabel(t, g.kind)}</span>
                  <span className="ml-auto rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {g.items.length}
                  </span>
                </Button>
                {!collapsed &&
                  g.items.map((cap) => {
                    const meta = metaText(t, cap);
                    const overridden = cap.effectiveSource === "project";
                    // builtin has no dedicated detail tab, so its rows don't navigate.
                    const navigable = !!onNavigateToKind && cap.kind !== "builtin";
                    return (
                      <div className="flex items-center gap-3 px-2 py-2 text-sm" key={cap.id}>
                        <span
                          className={cn(
                            "min-w-0 flex flex-1 flex-col gap-1",
                            navigable && "cursor-pointer hover:text-foreground",
                          )}
                          role={navigable ? "button" : undefined}
                          tabIndex={navigable ? 0 : undefined}
                          title={
                            navigable
                              ? t("settingsX.capOverview.openDetail", {
                                  label: kindLabel(t, g.kind),
                                })
                              : undefined
                          }
                          onClick={navigable ? () => onNavigateToKind?.(cap.kind) : undefined}
                          onKeyDown={
                            navigable
                              ? (e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    onNavigateToKind?.(cap.kind);
                                  }
                                }
                              : undefined
                          }
                        >
                          <span className="font-medium text-foreground">{cap.name}</span>
                          {cap.description && (
                            <span className="text-xs text-muted-foreground">{cap.description}</span>
                          )}
                          <span className="flex shrink-0 flex-wrap items-center gap-1">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px]",
                                cap.enabled ? "text-status-ok" : "text-muted-foreground",
                              )}
                            >
                              {cap.enabled ? <Check size={12} /> : <Circle size={12} />}
                              {effectiveLabel(t, cap)}
                            </span>
                            {selectedProject && (
                              <span
                                className={cn(
                                  "inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground",
                                  overridden && "text-primary",
                                )}
                              >
                                {projectStateLabel(t, cap)}
                              </span>
                            )}
                            {selectedProject && (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {baselineLabel(t, cap)}
                              </span>
                            )}
                            {meta && (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {meta}
                              </span>
                            )}
                          </span>
                        </span>
                        {scope === "user" ? (
                          <Switch
                            checked={cap.enabled}
                            disabled={savingId === cap.id}
                            onCheckedChange={(v) => void onUserToggle(cap, v)}
                          />
                        ) : (
                          <div
                            className="ml-auto flex items-center gap-2"
                            aria-label={t("settingsX.capOverview.projectOverrideAria", {
                              name: cap.name,
                            })}
                          >
                            {(["inherit", "on", "off"] as ProjectState[]).map((state) => {
                              const StateIcon = PROJECT_STATE_ICON[state];
                              const active = (cap.projectOverride ?? "inherit") === state;
                              return (
                                <Button
                                  type="button"
                                  key={state}
                                  variant="outline"
                                  size="sm"
                                  className={cn(
                                    "h-7 gap-1 px-2 text-xs",
                                    state === "on" && "text-status-ok",
                                    state === "off" && "text-status-err",
                                    active && "bg-accent",
                                  )}
                                  disabled={savingId === cap.id}
                                  onClick={() => void onProjectState(cap, state)}
                                >
                                  <StateIcon size={13} />
                                  {PROJECT_STATE_LABEL[state]}
                                </Button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            );
          })}

        {/* Panel Apps: project scope only, and a sibling of the capability
            groups rather than a CapabilityKind — they are Desktop application
            state, not agent capability state. */}
        {!loading && showsPanelAppGroup(scope) && (
          <div className="border-b last:border-b-0">
            <Button
              type="button"
              variant="ghost"
              className="h-auto w-full justify-start gap-2 px-2 py-2 text-left text-sm"
              aria-expanded={!panelAppsCollapsed}
              onClick={() => setPanelAppsCollapsed((prev) => !prev)}
            >
              <span className="text-muted-foreground" aria-hidden>
                {panelAppsCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              </span>
              <span className="text-muted-foreground" aria-hidden>
                <PanelTop size={15} />
              </span>
              <span>{t("settingsX.capOverview.groupPanelApp")}</span>
              <span className="ml-auto rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {panelApps.length > 0
                  ? `${panelApps.filter((app) => app.enabled).length} / ${panelApps.length}`
                  : 0}
              </span>
            </Button>
            {!panelAppsCollapsed && panelApps.length === 0 && (
              <p className="m-0 px-2 pb-2 text-xs text-muted-foreground">
                {t("settingsX.capOverview.panelAppNone")}
              </p>
            )}
            {!panelAppsCollapsed && panelApps.length > 0 && (
              <>
                <p className="m-0 px-2 pb-1 text-xs text-muted-foreground">
                  {t("settingsX.capOverview.panelAppHint")}
                </p>
                {panelApps.map((app) => {
                  const vetoed = app.projectBound && !app.enabled;
                  return (
                    <div className="px-2 py-2 text-sm" key={app.appId}>
                      <div className="flex items-start gap-3">
                        <span className="min-w-0 flex flex-1 flex-col gap-1">
                          <span className="flex flex-wrap items-center gap-2 font-medium text-foreground">
                            {app.title}
                            <span className="text-xs font-normal text-muted-foreground">
                              v{app.version}
                            </span>
                          </span>
                          {app.description && (
                            <span className="text-xs text-muted-foreground">{app.description}</span>
                          )}
                          <span className="flex shrink-0 flex-wrap items-center gap-1">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px]",
                                app.enabled ? "text-status-ok" : "text-muted-foreground",
                              )}
                            >
                              {app.enabled ? <Check size={12} /> : <Circle size={12} />}
                              {app.enabled
                                ? t("settingsX.capOverview.effectiveOn")
                                : t("settingsX.capOverview.effectiveOff")}
                            </span>
                            {vetoed && (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-status-warn">
                                {t("settingsX.capOverview.panelAppVetoed")}
                              </span>
                            )}
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
                              {app.appId}
                            </span>
                          </span>
                        </span>
                        <Switch
                          checked={app.projectBound}
                          disabled={savingPanelApp === app.appId}
                          aria-label={t("settingsX.capOverview.panelAppRowAria", {
                            name: app.title,
                          })}
                          onCheckedChange={(v) => void onPanelAppToggle(app, v)}
                        />
                      </div>
                      <PanelAppCapabilities
                        key={`${cwd}:${app.appId}:${app.revision}`}
                        permissions={app.permissions}
                        agent={app.agent}
                        nativeEntries={app.nativeEntries}
                      />
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
