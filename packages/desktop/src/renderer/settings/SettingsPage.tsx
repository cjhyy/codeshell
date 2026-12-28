import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Search,
  Settings as SettingsIcon,
  Sun,
  Sliders,
  User,
  Keyboard,
  Plug,
  Webhook,
  Wifi,
  Database,
  FileText,
  GitBranch,
  Terminal,
  ShieldCheck,
  Archive,
  Puzzle,
  Bot,
  Brain,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  Smartphone,
  Monitor,
  MessageSquare,
  Gauge,
  UsersRound,
  PawPrint,
  ChevronRight,
  X,
} from "lucide-react";
import { TextConnectionsPanel } from "./TextConnectionsPanel";
import { SessionDefaultModelSelector } from "./SessionDefaultModelSelector";
import { ModelCatalogPanel } from "./ModelCatalogPanel";
import { DigitalHumansSection } from "./DigitalHumansSection";
import { DataSourcesModule } from "./DataSourcesModule";
import { MemorySection } from "./MemorySection";
import { McpSection } from "./McpSection";
import { GeneralSection } from "./GeneralSection";
import { ComputerUseSettings } from "./ComputerUseSettings";
import { MimiSettingsEntry } from "./MimiSettingsEntry";
import type { MimiSettingsSection } from "../pet/settings/mimiSettingsSections";
import { CloudAccountSettings } from "./CloudAccountSettings";
import { ExternalRuntimeSettings } from "./ExternalRuntimeSettings";
import { NativePluginSettings } from "./NativePluginSettings";
import { ExtensionsPage, type ExtensionsPageProps } from "../extensions/ExtensionsPage";
import { ProjectInstructionsSection } from "../project-config/ProjectInstructionsSection";
import { ProjectOverviewSection } from "./ProjectOverviewSection";
import { AgentsSection } from "./AgentsSection";
import { SandboxSection } from "./SandboxSection";
import { AppearanceSection } from "./AppearanceSection";
import { CapabilitiesOverviewSection } from "./CapabilitiesOverviewSection";
import { ConversationSettingsSection } from "./ConversationSettingsSection";
import { ContextSettingsSection } from "./ContextSettingsSection";
import {
  ArchivedConversationsSection,
  ConnectionsSection,
  EnvironmentSection,
  GitSection,
  HooksSection,
  ImageSettingsSection,
  InstructionFilesSection,
  MobileRemoteSection,
  PersonalizationSection,
  ResponsePrefsSection,
  ShortcutsSection,
} from "./AdvancedSections";
import { projectLabel } from "../projects";
import type { TrackedProject } from "../projects";
import type { SessionIndex } from "../transcripts";
import type { RendererConfigurationTarget } from "../../preload/types";
import { useT } from "../i18n/I18nProvider";
import type { TFunction } from "../i18n/I18nProvider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleSelect } from "@/components/ui/simple-select";
import { useSettingsNavigationFocus } from "./useSettingsNavigationFocus";
import { cn } from "@/lib/utils";
import { NotificationHistory } from "../ui/NotificationHistory";
import { ProjectTrustNotice } from "../workspace-trust/ProjectTrustNotice";

export type SettingsModuleId =
  | "project-overview"
  | "account"
  | "general"
  | "computer-use"
  | "appearance"
  | "config"
  | "model-catalog"
  | "instructions"
  | "personalization"
  | "digital-humans"
  | "mimi"
  | "shortcuts"
  | "mcp"
  | "hooks"
  | "connections"
  | "external-runtimes"
  | "data-sources"
  | "git"
  | "environment"
  | "sandbox"
  | "conversation"
  | "context"
  | "mobile-remote"
  | "capabilities"
  | "plugins-skills"
  | "agents"
  | "memory"
  | "archived";

type SettingsScopeKind = "user" | "project";
export type SettingsScope = { kind: "user" } | { kind: "project"; path: string };

interface Module {
  id: SettingsModuleId;
  label: string;
  Icon: React.ComponentType<{ className?: string; size?: number }>;
  /** Extra words search matches, for modules whose label does not say what is inside. */
  keywords?: string;
  /** Which scopes this module can render in. Defaults to user-only. */
  scopes?: readonly SettingsScopeKind[];
  /** Draft-heavy editors keep their existing guarded scope picker until the
   * settings-wide dirty-state registry exists. */
  scopeControl?: "page" | "internal";
}

interface ModuleGroup {
  /** Section header shown above the group; "" renders no header. */
  title: string;
  modules: Module[];
}

function SettingsSearchField({
  inputRef,
  query,
  onChange,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  onChange: (value: string) => void;
}) {
  const { t } = useT();
  return (
    <div className="relative" data-settings-search-field>
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <Input
        ref={inputRef}
        value={query}
        type="search"
        className="h-9 rounded-lg border-border/70 bg-background pl-8 pr-8 text-xs shadow-none [&::-webkit-search-cancel-button]:hidden"
        placeholder={t("settingsX.page.searchPlaceholder")}
        aria-label={t("settingsX.page.searchPlaceholder")}
        onChange={(event) => onChange(event.target.value)}
      />
      {query ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="absolute right-1 top-1 size-7 text-muted-foreground"
          aria-label={t("settingsX.page.clearSearch")}
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}

export function moduleSupportsScope(
  module: { scopes?: readonly SettingsScopeKind[] },
  scope: SettingsScope,
): boolean {
  return (module.scopes ?? ["user"]).includes(scope.kind);
}

export function moduleUsesPageScope(module: { scopeControl?: "page" | "internal" }): boolean {
  return module.scopeControl !== "internal";
}

/** Instruction files are read whatever the decision is; the panels tab carries its own notice. */
const MODULES_WITHOUT_TRUST_NOTICE = new Set<SettingsModuleId>(["instructions", "plugins-skills"]);

const SETTINGS_LAST_MODULE_KEY = "codeshell:settings:last-module";

function moduleStorageKey(scope: SettingsScopeKind): string {
  return `${SETTINGS_LAST_MODULE_KEY}:${scope}`;
}

function storedModuleId(modules: Module[], scope: SettingsScopeKind): SettingsModuleId | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    // The unscoped key is a one-time compatibility fallback for users who
    // opened Settings before scope-aware navigation existed. It represented
    // the old global-only page, so never reuse it as a project preference.
    const stored =
      window.localStorage.getItem(moduleStorageKey(scope)) ??
      (scope === "user" ? window.localStorage.getItem(SETTINGS_LAST_MODULE_KEY) : null);
    return modules.find(({ id }) => id === stored)?.id;
  } catch {
    return undefined;
  }
}

export function preferredModuleForScope<Id extends string>(
  modules: ReadonlyArray<{ id: Id; scopes?: readonly SettingsScopeKind[] }>,
  current: Id,
  scope: SettingsScope,
  remembered?: Id,
): Id {
  const currentModule = modules.find((module) => module.id === current);
  if (currentModule && moduleSupportsScope(currentModule, scope)) return currentModule.id;
  const rememberedModule = modules.find((module) => module.id === remembered);
  if (rememberedModule && moduleSupportsScope(rememberedModule, scope)) return rememberedModule.id;
  return modules.find((module) => moduleSupportsScope(module, scope))?.id ?? current;
}

export function matchesSettingsModule(
  query: string,
  label: string,
  groupTitle: string,
  keywords = "",
): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return `${label} ${groupTitle} ${keywords}`.toLocaleLowerCase().includes(needle);
}

/**
 * Grouped left-nav. The "扩展能力" group is the #4 conceptual
 * unification: MCP servers, plugins/skills, subagents, and hooks are
 * all "ways to extend what the agent can do", so they live under one
 * heading instead of being scattered through a flat list. The data
 * surfaces (each section's own UI) are unchanged — this is the
 * information-architecture half of the alignment.
 */
function buildModuleGroups(t: TFunction): ModuleGroup[] {
  return [
    {
      title: "",
      modules: [
        // Project-scope landing page: must stay FIRST so the scope
        // auto-jump (and the initial-state scope check) naturally lands
        // here when entering project scope from a user-only module.
        {
          id: "project-overview",
          label: t("settingsX.page.projectOverview"),
          Icon: LayoutDashboard,
          scopes: ["project"],
        },
        {
          id: "general",
          label: t("settingsX.page.general"),
          Icon: SettingsIcon,
          scopes: ["user", "project"],
        },
        { id: "account", label: t("settingsX.cloudAccount.manage"), Icon: User },
        { id: "appearance", label: t("settingsX.page.appearance"), Icon: Sun },
        {
          id: "config",
          label: t("settingsX.page.config"),
          Icon: Sliders,
          scopes: ["user", "project"],
        },
        // model-catalog deliberately stays user-only: ModelCatalogPanel
        // ignores its scope props (window.codeshell.getModelCatalog has no
        // per-project variant), so offering it in project scope would lie.
        { id: "model-catalog", label: t("settingsX.page.modelCatalog"), Icon: LayoutTemplate },
        {
          id: "instructions",
          label: t("settingsX.page.instructions"),
          Icon: FileText,
          scopes: ["user", "project"],
        },
        {
          id: "personalization",
          label: t("settingsX.page.personalization"),
          Icon: User,
          scopes: ["user", "project"],
        },
        {
          id: "digital-humans",
          label: t("settingsX.page.digitalHumans"),
          Icon: UsersRound,
          scopes: ["user", "project"],
        },
        // Mimi keeps its own settings page; this entry finds it and jumps there.
        {
          id: "mimi",
          label: t("mimiSettings.entry.label"),
          Icon: PawPrint,
          keywords: t("mimiSettings.entry.keywords"),
        },
        { id: "shortcuts", label: t("settingsX.page.shortcuts"), Icon: Keyboard },
      ],
    },
    {
      title: t("settingsX.page.groupExtend"),
      modules: [
        {
          id: "capabilities",
          label: t("settingsX.page.capabilities"),
          Icon: Layers,
          scopes: ["user", "project"],
        },
        { id: "mcp", label: t("settingsX.page.mcp"), Icon: Plug, scopes: ["user", "project"] },
        {
          id: "plugins-skills",
          label: t("settingsX.page.plugins"),
          Icon: Puzzle,
          scopes: ["user", "project"],
        },
        {
          id: "agents",
          label: t("settingsX.page.agents"),
          Icon: Bot,
          scopeControl: "internal",
        },
        {
          id: "hooks",
          label: t("settingsX.page.hooks"),
          Icon: Webhook,
          scopes: ["user", "project"],
        },
      ],
    },
    {
      title: t("settingsX.page.groupEnvConn"),
      modules: [
        {
          id: "connections",
          label: t("settingsX.page.connections"),
          Icon: Wifi,
          scopes: ["user", "project"],
        },
        { id: "external-runtimes", label: t("runtimeSettings.label"), Icon: Terminal },
        {
          id: "data-sources",
          label: t("settingsX.page.dataSources"),
          Icon: Database,
          scopes: ["user", "project"],
        },
        { id: "git", label: "Git", Icon: GitBranch },
        {
          id: "environment",
          label: t("settingsX.page.environment"),
          Icon: Terminal,
          scopeControl: "internal",
        },
        {
          id: "sandbox",
          label: t("settingsX.page.sandbox"),
          Icon: ShieldCheck,
          scopeControl: "internal",
        },
        { id: "computer-use", label: t("settingsX.page.computerUse"), Icon: Monitor },
        { id: "conversation", label: t("settingsX.page.conversation"), Icon: MessageSquare },
        { id: "context", label: t("settingsX.page.context"), Icon: Gauge },
        { id: "mobile-remote", label: t("settingsX.page.mobileRemote"), Icon: Smartphone },
      ],
    },
    {
      title: t("settingsX.page.groupData"),
      modules: [
        { id: "memory", label: t("settingsX.page.memory"), Icon: Brain },
        { id: "archived", label: t("settingsX.page.archived"), Icon: Archive },
      ],
    },
  ];
}

interface Props {
  activeProjectPath: string | null;
  /** When set, open in project scope for this project (project_config route). */
  initialProjectPath?: string | null;
  /** Explicit destination for deep links into Settings. */
  initialModule?: SettingsModuleId;
  projects: TrackedProject[];
  sessionIndices: Record<string, SessionIndex>;
  onRestoreArchivedSession: (projectId: string | null, sessionId: string) => void;
  onDeleteArchivedSession: (projectId: string | null, sessionId: string) => void;
  isMac: boolean;
  isFullscreen: boolean;
  onBack: () => void;
  /** Jump to the full digital-humans page (market / teams). */
  onOpenDigitalHumans?: () => void;
  /** Open the Mimi settings page (on a section); "back" there returns to `fromModule`. */
  onOpenMimiSettings?: (target: {
    section?: MimiSettingsSection;
    fromModule: SettingsModuleId;
  }) => void;
  /** Open account connections directly on the Link category. */
  onOpenLink?: () => void;
  onOpenCompanionPanel?: ExtensionsPageProps["onOpenCompanionPanel"];
}

/**
 * Full-page Settings (matches the settings-page reference screenshot).
 *
 * Layout: top header with ← 返回应用, left module list, right content
 * panel. Each module renders into the right panel; existing section
 * components (ModelSection / PermissionSection / McpSection / etc.)
 * are reused so we don't fork the model/permission/mcp UIs.
 */
export function SettingsPage({
  activeProjectPath,
  initialProjectPath,
  initialModule,
  projects,
  sessionIndices,
  onRestoreArchivedSession,
  onDeleteArchivedSession,
  isMac,
  isFullscreen,
  onBack,
  onOpenDigitalHumans,
  onOpenMimiSettings,
  onOpenLink,
  onOpenCompanionPanel,
}: Props) {
  const { t } = useT();
  const MODULE_GROUPS = useMemo(() => buildModuleGroups(t), [t]);
  const MODULES = useMemo(() => MODULE_GROUPS.flatMap((group) => group.modules), [MODULE_GROUPS]);
  // Scope-check the stored module in the initializer (not the auto-jump
  // effect) so opening in project scope never flashes an unsupported
  // module for one frame before jumping.
  const [active, setActive] = useState<SettingsModuleId>(() => {
    const initialScope: SettingsScope = initialProjectPath
      ? { kind: "project", path: initialProjectPath }
      : { kind: "user" };
    const fallback: SettingsModuleId =
      initialScope.kind === "project" ? "project-overview" : "general";
    return preferredModuleForScope(
      MODULES,
      initialModule ?? storedModuleId(MODULES, initialScope.kind) ?? fallback,
      initialScope,
    );
  });
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const narrowSearchRef = useRef<HTMLInputElement>(null);
  const desktopNavigationRef = useRef<HTMLElement>(null);
  const narrowNavigationRef = useRef<HTMLDivElement>(null);
  const moduleHeadingRef = useRef<HTMLHeadingElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const focusModuleHeading = useRef<HTMLElement | null>(null);
  const focusInitialModuleHeading = useRef(!!initialModule);
  const restoreNavigationAfterPopupClose = useSettingsNavigationFocus(
    desktopNavigationRef,
    narrowNavigationRef,
  );
  const [scopeState, setScopeState] = useState<SettingsScope>(() =>
    initialProjectPath ? { kind: "project", path: initialProjectPath } : { kind: "user" },
  );
  // The library is a temporary stop when adding reusable documents for a project.
  const [dataSourcesReturnProjectId, setDataSourcesReturnProjectId] = useState<string | null>(null);
  const scope: "user" | "project" = scopeState.kind;
  const scopeProjectPath = scopeState.kind === "project" ? scopeState.path : null;
  const scopeProject =
    scopeState.kind === "project"
      ? (projects.find((project) => project.path === scopeState.path) ?? null)
      : null;
  const digitalHumansProjectId =
    scopeState.kind === "project"
      ? (scopeProject?.id ?? null)
      : (projects.find((project) => project.path === activeProjectPath)?.id ?? null);
  const digitalHumansConfigurationTarget = useMemo<RendererConfigurationTarget>(
    () => (digitalHumansProjectId ? { projectId: digitalHumansProjectId } : { noRepo: true }),
    [digitalHumansProjectId],
  );
  const showTrafficLightGutter = isMac && !isFullscreen;
  const activeModule = MODULES.find((module) => module.id === active) ?? MODULES[0];
  const ActiveModuleIcon = activeModule?.Icon ?? SettingsIcon;
  const activeUsesPageScope = activeModule ? moduleUsesPageScope(activeModule) : true;
  const activeGroup =
    MODULE_GROUPS.find((group) => group.modules.some((module) => module.id === active))?.title ??
    "";
  const filteredGroups = useMemo(
    () =>
      MODULE_GROUPS.map((group) => ({
        ...group,
        modules: group.modules.filter(
          (module) =>
            moduleSupportsScope(module, scopeState) &&
            matchesSettingsModule(query, module.label, group.title, module.keywords),
        ),
      })).filter((group) => group.modules.length > 0),
    [MODULE_GROUPS, query, scopeState],
  );
  const resultCount = filteredGroups.reduce((count, group) => count + group.modules.length, 0);
  // A section's local drafts, cached snapshots, probes, and in-flight loads
  // belong to one concrete settings target. Remount on scope/project changes
  // so state from project A cannot flash or save into project B.
  const contentTargetKey =
    scopeState.kind === "project" ? `project:${scopeState.path}:${active}` : `user:${active}`;

  useLayoutEffect(() => {
    // A newly selected module starts at its heading, even when the previous
    // module was scrolled far down or the window is short.
    if (contentRef.current) contentRef.current.scrollTop = 0;
    // Explicit links replace the surface that owned focus (e.g. the account
    // menu). Start keyboard navigation at the destination, once per visit.
    if (focusInitialModuleHeading.current) {
      focusInitialModuleHeading.current = false;
      moduleHeadingRef.current?.focus({ preventScroll: true });
    }
  }, [contentTargetKey]);

  useEffect(() => {
    try {
      // Persist the registered destination, never an incoming link or raw storage value.
      if (activeModule && moduleSupportsScope(activeModule, scopeState)) {
        window.localStorage.setItem(moduleStorageKey(scopeState.kind), activeModule.id);
      }
    } catch {
      // Storage can be disabled; settings navigation still works in-memory.
    }
  }, [activeModule, scopeState]);

  // Defensive fallback for externally-driven scope changes. Normal picker
  // changes use changeScope() below, which updates scope + module together.
  useEffect(() => {
    if (activeModule && !moduleSupportsScope(activeModule, scopeState)) {
      setActive(
        preferredModuleForScope(
          MODULES,
          active,
          scopeState,
          storedModuleId(MODULES, scopeState.kind),
        ),
      );
    }
  }, [scopeState, activeModule, active, MODULES]);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "f") {
        // Both responsive layouts stay mounted. Use their actual visibility so
        // resizing never directs the shortcut into the hidden desktop sidebar.
        const input = [searchRef.current, narrowSearchRef.current].find(
          (candidate) => candidate && candidate.getClientRects().length > 0,
        );
        if (!input) return;
        event.preventDefault();
        input.focus();
      }
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  const selectModule = (id: SettingsModuleId) => {
    setActive(id);
    setQuery("");
  };

  useLayoutEffect(() => {
    const source = focusModuleHeading.current;
    focusModuleHeading.current = null;
    if (source && (document.activeElement === source || document.activeElement === document.body)) {
      moduleHeadingRef.current?.focus();
    }
  }, [active, query]);

  const changeScope = (next: SettingsScope) => {
    setActive((current) =>
      preferredModuleForScope(MODULES, current, next, storedModuleId(MODULES, next.kind)),
    );
    setScopeState(next);
    setQuery("");
  };

  // The selected project disappeared (removed from tracked list) → fall back
  // to global and restore the user's last global module in the same render.
  useEffect(() => {
    if (scopeState.kind === "project" && !projects.some((p) => p.path === scopeState.path)) {
      changeScope({ kind: "user" });
    }
    // changeScope intentionally omitted: it is render-local and this effect is
    // driven only by project membership / selected scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, scopeState]);

  const mobileOptions = MODULE_GROUPS.map((group) => ({
    label: group.title || t("settingsX.page.settings"),
    options: group.modules
      .filter((module) => moduleSupportsScope(module, scopeState))
      .map((module) => ({ value: module.id, label: module.label })),
  })).filter((group) => group.options.length > 0);

  const moduleNavigation = (
    <>
      {query ? (
        <p className="mb-3 px-2 text-[11px] text-muted-foreground" role="status">
          {t("settingsX.page.searchResults", { count: resultCount })}
        </p>
      ) : null}

      {filteredGroups.map((group) => (
        <div key={group.title || "_top"} className="mb-5 last:mb-0">
          {group.title && (
            <div className="mb-2 px-2.5 text-[11px] font-semibold tracking-wide text-muted-foreground">
              {group.title}
            </div>
          )}
          {group.modules.map(({ id, label, Icon }) => (
            <Button
              key={id}
              type="button"
              variant="ghost"
              size="sm"
              className={cn(
                "mb-0.5 h-9 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[13px] font-normal",
                active === id
                  ? "bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary"
                  : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
              )}
              aria-current={active === id ? "page" : undefined}
              data-settings-module={id}
              onClick={(event) => {
                if (narrowNavigationRef.current?.contains(event.currentTarget)) {
                  focusModuleHeading.current = event.currentTarget;
                }
                selectModule(id);
              }}
            >
              <Icon size={15} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-left">{label}</span>
              {active === id && (
                <ChevronRight size={12} className="shrink-0 opacity-60" aria-hidden />
              )}
            </Button>
          ))}
        </div>
      ))}

      {filteredGroups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card/60 px-3 py-6 text-center">
          <Search className="mx-auto mb-3 size-5 text-muted-foreground/60" aria-hidden />
          <p className="text-xs leading-5 text-muted-foreground">
            {t("settingsX.page.noSearchResults")}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3 h-7 rounded-lg text-xs"
            onClick={() => {
              setQuery("");
              [searchRef.current, narrowSearchRef.current]
                .find((input) => input?.getClientRects().length)
                ?.focus();
            }}
          >
            {t("settingsX.page.clearSearch")}
          </Button>
        </div>
      ) : null}
    </>
  );

  return (
    <div className="h-full min-h-0 min-w-0 overflow-hidden bg-background">
      <div className="flex h-full min-h-0 max-[720px]:flex-col">
        <nav
          ref={desktopNavigationRef}
          aria-label={t("settingsX.page.settingsNav")}
          className={cn(
            "flex min-h-0 w-60 shrink-0 flex-col border-r border-border/70 bg-muted/25 max-[1100px]:w-56 max-[720px]:hidden",
            showTrafficLightGutter ? "pt-8" : "pt-3",
          )}
        >
          <div className="shrink-0 border-b border-border/60 px-3 pb-3">
            <Button
              variant="ghost"
              size="sm"
              className="mb-3 h-8 w-full justify-start gap-2 rounded-lg px-2 text-xs text-muted-foreground"
              data-settings-back
              onClick={onBack}
            >
              <ArrowLeft size={14} />
              <span>{t("settingsX.page.back")}</span>
            </Button>

            <div className="mb-4 flex items-center gap-2.5 px-2">
              <span className="flex size-8 items-center justify-center rounded-xl border border-border/70 bg-card text-foreground shadow-sm">
                <SettingsIcon className="size-4" aria-hidden />
              </span>
              <span className="text-base font-semibold tracking-tight">
                {t("settingsX.page.settings")}
              </span>
              <span className="ml-auto">
                <NotificationHistory onCloseAutoFocus={restoreNavigationAfterPopupClose} />
              </span>
            </div>

            <SettingsSearchField inputRef={searchRef} query={query} onChange={setQuery} />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] px-3 pb-4 pt-3">
            {moduleNavigation}
          </div>
        </nav>

        <div
          ref={narrowNavigationRef}
          className={cn(
            "hidden shrink-0 border-b border-border/70 bg-muted/25 px-3 pb-3 max-[720px]:flex max-[720px]:flex-col max-[720px]:gap-2",
            showTrafficLightGutter ? "pt-9" : "pt-3",
          )}
        >
          <div className="flex w-full items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              aria-label={t("settingsX.page.back")}
              data-settings-back
              onClick={onBack}
            >
              <ArrowLeft className="size-4" aria-hidden />
            </Button>
            <SimpleSelect<SettingsModuleId>
              value={active}
              options={mobileOptions}
              ariaLabel={t("settingsX.page.settingsNav")}
              className="min-w-0 flex-1 rounded-lg bg-background"
              triggerProps={{ "data-settings-module-picker": true }}
              onCloseAutoFocus={restoreNavigationAfterPopupClose}
              onChange={selectModule}
            />
            <NotificationHistory onCloseAutoFocus={restoreNavigationAfterPopupClose} />
          </div>
          <SettingsSearchField inputRef={narrowSearchRef} query={query} onChange={setQuery} />
          {query.trim() && (
            <nav
              aria-label={t("settingsX.page.settingsNav")}
              className="max-h-[40vh] overflow-y-auto [scrollbar-gutter:stable] rounded-xl border border-border/70 bg-background p-2"
            >
              {moduleNavigation}
            </nav>
          )}
        </div>

        {/* Reserve scrollbar space while modules load or search results change. */}
        <main
          ref={contentRef}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] px-8 pb-10 pt-8 max-[1100px]:px-6 max-[720px]:px-4 max-[720px]:pt-5"
        >
          <div className="mx-auto w-full max-w-5xl">
            <div className="mb-7 rounded-2xl border border-border/70 bg-muted/20 p-5 max-[720px]:p-4">
              <div className="flex min-w-0 items-center gap-3.5">
                <span className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-primary/10 bg-primary/10 text-primary">
                  <ActiveModuleIcon size={21} aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground">
                    {activeGroup || t("settingsX.page.settings")}
                  </p>
                  <h1
                    ref={moduleHeadingRef}
                    tabIndex={-1}
                    className="break-words text-xl font-semibold tracking-tight focus:outline-none"
                  >
                    {activeModule?.label}
                  </h1>
                </div>
              </div>
              {activeUsesPageScope && scopeState.kind === "project" ? (
                <p className="mt-4 border-t border-border/60 pt-3 text-xs leading-5 text-muted-foreground">
                  {t("settingsX.page.projectScopeHint")}
                </p>
              ) : null}
              {activeUsesPageScope && scopeProjectPath ? (
                <p
                  className="mt-1 break-all font-mono text-[11px] leading-5 text-muted-foreground"
                  title={scopeProjectPath}
                >
                  {scopeProject ? `${projectLabel(scopeProject)} · ` : ""}
                  {scopeProjectPath}
                </p>
              ) : null}
              {activeUsesPageScope &&
              scopeProjectPath &&
              !MODULES_WITHOUT_TRUST_NOTICE.has(active) ? (
                <ProjectTrustNotice
                  projectPath={scopeProjectPath}
                  showTrusted={active === "project-overview"}
                  className="mt-3"
                />
              ) : null}
            </div>

            <div key={contentTargetKey} className="flex flex-col gap-6">
              {active === "project-overview" && (
                <ProjectOverviewSection
                  groups={MODULE_GROUPS.map((group) => ({
                    title: group.title || t("projectConfig.overview.basics"),
                    modules: group.modules.filter(
                      (module) =>
                        module.id !== "project-overview" && moduleSupportsScope(module, scopeState),
                    ),
                  }))}
                  onSelect={(id) => {
                    focusModuleHeading.current = document.activeElement as HTMLElement;
                    selectModule(id);
                  }}
                />
              )}
              {active === "general" && (
                <GeneralSection
                  scope={scope}
                  activeProjectPath={scopeProjectPath ?? activeProjectPath}
                />
              )}
              {active === "computer-use" && (
                <ComputerUseSettings
                  onOpenMimiSettings={
                    onOpenMimiSettings
                      ? () =>
                          onOpenMimiSettings({ section: "appearance", fromModule: "computer-use" })
                      : undefined
                  }
                />
              )}
              {active === "mimi" && (
                <MimiSettingsEntry
                  onOpen={
                    onOpenMimiSettings
                      ? (section) => onOpenMimiSettings({ section, fromModule: "mimi" })
                      : undefined
                  }
                />
              )}
              {active === "account" && <CloudAccountSettings onOpenLink={onOpenLink} />}
              {active === "appearance" && <AppearanceSection />}
              {active === "config" && (
                <>
                  <SessionDefaultModelSelector
                    scope={scope}
                    activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  />
                  <TextConnectionsPanel
                    scope={scope}
                    activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  />
                  <ImageSettingsSection
                    scope={scope}
                    activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  />
                </>
              )}
              {active === "model-catalog" && (
                <ModelCatalogPanel
                  scope={scope}
                  activeProjectPath={scopeProjectPath ?? activeProjectPath}
                />
              )}
              {active === "instructions" &&
                (scope === "project" && scopeProject ? (
                  <ProjectInstructionsSection
                    projectId={scopeProject.id}
                    rootId={scopeProject.primaryRootId}
                    cwd={scopeProject.path}
                  />
                ) : (
                  <InstructionFilesSection
                    scope={scope}
                    activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  />
                ))}
              {active === "personalization" && (
                <>
                  <ResponsePrefsSection
                    scope={scope}
                    activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  />
                  <PersonalizationSection
                    scope={scope}
                    activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  />
                </>
              )}
              {active === "digital-humans" && (
                <DigitalHumansSection
                  scope={scope}
                  // Global library editing still needs the active project for
                  // requirement installation and project-scoped Skill status.
                  projectPath={scopeProjectPath ?? activeProjectPath}
                  configurationTarget={digitalHumansConfigurationTarget}
                  onOpenDigitalHumans={onOpenDigitalHumans}
                />
              )}
              {active === "shortcuts" && <ShortcutsSection isMac={isMac} />}
              {active === "capabilities" && (
                <CapabilitiesOverviewSection
                  scope={scope}
                  projectPath={scopeProjectPath}
                  projectLabel={scopeProject ? projectLabel(scopeProject) : undefined}
                  onNavigateToKind={
                    scope === "user"
                      ? (kind) => {
                          const target: Record<string, SettingsModuleId> = {
                            mcp: "mcp",
                            skill: "plugins-skills",
                            plugin: "plugins-skills",
                            agent: "agents",
                          };
                          const next = target[kind];
                          if (next) selectModule(next);
                        }
                      : undefined
                  }
                />
              )}
              {active === "mcp" && (
                // Keep the active app project available for global-scope
                // runtime preview, while settingsProjectPath identifies the
                // selected project when editing project scope.
                <McpSection
                  scope={scope}
                  activeProjectPath={activeProjectPath}
                  settingsProjectPath={scopeProjectPath}
                />
              )}
              {active === "hooks" && <HooksSection scope={scope} projectPath={scopeProjectPath} />}
              {active === "connections" && (
                <ConnectionsSection
                  scope={scope}
                  activeProjectPath={scopeProjectPath ?? activeProjectPath}
                />
              )}
              {active === "external-runtimes" && scope === "user" && <ExternalRuntimeSettings />}
              {active === "data-sources" && (
                <DataSourcesModule
                  projects={projects}
                  scope={scope}
                  projectId={scopeProject?.id ?? null}
                  returnProjectId={dataSourcesReturnProjectId}
                  onManageCollections={() => {
                    setDataSourcesReturnProjectId(scopeProject?.id ?? null);
                    changeScope({ kind: "user" });
                  }}
                  onOpenProject={(projectId) => {
                    const project = projects.find((item) => item.id === projectId);
                    if (!project) return;
                    setDataSourcesReturnProjectId(null);
                    changeScope({ kind: "project", path: project.path });
                    selectModule("data-sources");
                  }}
                  onManageConnections={onOpenLink}
                />
              )}
              {active === "git" && <GitSection />}
              {active === "environment" && <EnvironmentSection projects={projects} />}
              {active === "sandbox" && <SandboxSection projects={projects} />}
              {active === "conversation" && <ConversationSettingsSection />}
              {active === "context" && <ContextSettingsSection />}
              {active === "mobile-remote" && <MobileRemoteSection />}
              {active === "plugins-skills" && scope === "user" && <NativePluginSettings />}
              {active === "plugins-skills" && (
                // Settings and the standalone sidebar entry share one complete
                // manager. Neither path should add a second discovery click.
                <ExtensionsPage
                  activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  showDiscover={false}
                  onOpenCompanionPanel={
                    scopeProjectPath && scopeProjectPath !== activeProjectPath
                      ? undefined
                      : onOpenCompanionPanel
                  }
                  embedded
                />
              )}
              {active === "agents" && <AgentsSection projects={projects} />}
              {active === "memory" && (
                <MemorySection
                  scope={scope}
                  activeProjectPath={scopeProjectPath ?? activeProjectPath}
                  projects={projects}
                />
              )}
              {active === "archived" && (
                <ArchivedConversationsSection
                  projects={projects}
                  sessionIndices={sessionIndices}
                  onRestore={onRestoreArchivedSession}
                  onDelete={onDeleteArchivedSession}
                />
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
