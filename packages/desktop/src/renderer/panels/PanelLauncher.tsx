import React, { useEffect, useId, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  LoaderCircle,
  RefreshCw,
  Search,
  Settings2,
  SquareTerminal,
  SquareArrowOutUpRight,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useT } from "../i18n/I18nProvider";
import { panelEntryTitle, type PanelEntry } from "./PanelRegistry";
import { usePanelCatalogState } from "./PanelCatalogContext";
import { PanelStartupToggle } from "./PanelStartupToggle";
import { PanelStartupList } from "./PanelStartupList";
import { PanelConsoleDefault } from "./PanelConsoleDefault";
import { panelConsoleChoices } from "./panelConsoleChoices";
import { PanelLauncherTerminals, type RetainedTerminals } from "./PanelLauncherTerminals";
import { terminalSearch, type PanelConsoleFilter } from "./panelTerminalNavigation";
import { guardPanelActivation, usePanelTextComposition } from "./usePanelComposition";

interface Props {
  projectPath?: string | null;
  entries: readonly PanelEntry[];
  onPick: (kind: string) => void;
  onOpenStartupViews?: (visibleKinds: ReadonlySet<string>) => void;
  onPickConsole?: (filter: PanelConsoleFilter) => void;
  terminals?: RetainedTerminals;
  onOpenWindow?: (kind: string) => void;
  openingWindowKinds?: ReadonlySet<string>;
  active?: boolean;
  /** Increment only for an explicit + action, never for ordinary tab switching. */
  focusRequest?: number;
  settingsRequest?: number;
  onStartSettings?: (search: string) => void;
  initialSettingsSearch?: string;
}

// Move actual focus in display order. Tab still reaches each row's secondary
// controls. Never infer an action or toggle a preference from a navigation key.
const resultTargets =
  "[data-panel-launcher-kind],[data-launcher-terminal],[data-startup-title],[data-cli-fallback]";
function navigateResults(event: React.KeyboardEvent<HTMLElement>, input: HTMLInputElement) {
  const { key, target } = event;
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(target instanceof HTMLElement) ||
    target !== document.activeElement
  )
    return;
  const search = target === input;
  if (!search && !target.matches(resultTargets)) return;
  if (
    key !== "ArrowDown" &&
    key !== "ArrowUp" &&
    (search || (key !== "Home" && key !== "End" && key !== "Escape"))
  )
    return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(resultTargets));
  if (!rows.length) return;
  const index = rows.indexOf(target);
  let next: HTMLElement | undefined;
  if (key === "Escape") next = input;
  else if (key === "Home") next = rows[0];
  else if (key === "End") next = rows.at(-1);
  else if (key === "ArrowUp") next = search ? rows.at(-1) : (rows[index - 1] ?? input);
  else next = rows[index + 1] ?? input;
  event.preventDefault();
  event.stopPropagation();
  next?.focus({ preventScroll: true });
  next?.scrollIntoView({ block: "nearest" });
}

/** Local catalog selection; opening a launcher never mounts the listed panels. */
export function PanelLauncher({
  projectPath,
  entries,
  onPick,
  onOpenStartupViews,
  onPickConsole,
  terminals = [],
  onOpenWindow,
  openingWindowKinds,
  active = true,
  focusRequest = 0,
  settingsRequest = 0,
  onStartSettings,
  initialSettingsSearch,
}: Props) {
  const { t } = useT();
  const catalog = usePanelCatalogState();
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const previousActivation = useRef({ active: false, focusRequest: 0 });
  useEffect(() => {
    const previous = previousActivation.current;
    previousActivation.current = { active, focusRequest };
    if (active && (!previous.active || focusRequest > previous.focusRequest))
      catalogRef.current.refresh();
  }, [active, focusRequest]);
  const id = useId();
  const [pickerQuery, setPickerQuery] = useState(initialSettingsSearch ?? "");
  const [settingsQuery, setSettingsQuery] = useState("");
  const [settingsProject, setSettingsProject] = useState<string | null>(
    initialSettingsSearch === undefined ? null : (projectPath ?? null),
  );
  const hasSettings =
    Boolean(projectPath) &&
    entries.some(
      (entry) => !entry.internalOnly && entry.owner.kind === "panel-app" && entry.startup,
    );
  const managing = hasSettings && settingsProject === projectPath;
  const query = managing ? settingsQuery : pickerQuery;
  const setQuery = managing ? setSettingsQuery : setPickerQuery;
  const searchRef = useRef<HTMLInputElement>(null);
  const terminalStartupRef = useRef<HTMLDivElement>(null);
  const ime = usePanelTextComposition(setQuery);
  const toolsRef = useRef<HTMLElement>(null);
  const launcherRef = useRef<HTMLElement>(null);
  const consoles = panelConsoleChoices(entries);
  const searchLabel = t(
    !managing
      ? "panels.launcher.searchPlaceholder"
      : consoles.length
        ? "panels.launcher.searchSettings"
        : "panels.launcher.searchViewSettings",
  );
  const toggleSettings = () => {
    if (!managing && onStartSettings) return onStartSettings(pickerQuery);
    setSettingsProject(managing ? null : (projectPath ?? null));
    setSettingsQuery("");
    searchRef.current?.focus();
  };
  const busy = catalog.loading || catalog.refreshing;
  const consumedFocusRequest = useRef(0);
  const consumedSettingsRequest = useRef(0);
  useEffect(() => {
    if (
      !active ||
      !hasSettings ||
      !projectPath ||
      settingsRequest <= consumedSettingsRequest.current
    )
      return;
    consumedSettingsRequest.current = settingsRequest;
    setSettingsProject(projectPath);
    setSettingsQuery("");
    if (launcherRef.current) launcherRef.current.scrollTop = 0;
    searchRef.current?.focus({ preventScroll: true });
  }, [active, hasSettings, projectPath, settingsRequest]);
  useEffect(() => {
    if (active && focusRequest > consumedFocusRequest.current) {
      consumedFocusRequest.current = focusRequest;
      if (launcherRef.current) launcherRef.current.scrollTop = 0;
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [active, focusRequest]);
  const search = (ime.confirmed ?? query).trim().toLocaleLowerCase();
  const available = entries
    .filter(
      (entry) =>
        !entry.internalOnly && (!managing || (entry.owner.kind === "panel-app" && entry.startup)),
    )
    .map((entry) => ({ entry, title: panelEntryTitle(entry, (key) => t(key as never)) }));
  const terms = search.match(/\S+/gu) ?? [];
  const hasTerminal = entries.some((entry) => !entry.internalOnly && entry.key === "terminal");
  const canPickConsole = Boolean(projectPath && onPickConsole && hasTerminal && consoles.length);
  // CLI is a tab lookup even before the first console opens. Never fall
  // through to a GUI title such as "client" and open it on Enter.
  const lookup = !managing && terms[0] === "cli" && (hasTerminal || terminals.length > 0);
  const matchesTab = terminalSearch(terms.slice(1).join(" "));
  const retained = lookup
    ? terminals.filter((tab) =>
        matchesTab(tab.number, [
          tab.name,
          tab.appId,
          consoles.find((choice) => choice.appId === tab.appId)?.title ?? "",
        ]),
      )
    : !managing && !search
      ? terminals
      : [];
  const singleTab = lookup && retained.length === 1 ? retained[0] : undefined;
  const filtered = available.filter(({ entry, title }) => {
    if (lookup) return false;
    if (!terms.length) return true;
    const appId = entry.owner.kind === "panel-app" ? entry.owner.appId : "";
    const startup = managing ? entry.startup : undefined;
    const fields = [title, entry.key, appId];
    if (startup) fields.push(startup.version, ...startup.services);
    const label = fields.join("\n").toLocaleLowerCase();
    return terms.every((term) => {
      // A name such as "client" alone cannot advertise console support.
      if (startup && term === "cli") return startup.hasConsole;
      if (startup && ["service", "services", "后台服务", "服务"].includes(term))
        return startup.services.length > 0;
      return label.includes(term);
    });
  });
  const tools = filtered.filter(({ entry }) => entry.owner.kind !== "panel-app");
  const offerPicker = lookup && !retained.length && canPickConsole;
  // Carry only a matching package search into the explicit chooser. A missed
  // tab number or a custom tab name should still offer the complete catalog.
  const pickerFilter =
    offerPicker &&
    consoles.some((choice) => matchesTab(null, [choice.title, choice.appId, choice.version]))
      ? (ime.confirmed ?? query).trim().split(/\s+/u).slice(1).join(" ")
      : "";
  const panels = filtered.filter(({ entry }) => entry.owner.kind === "panel-app");
  // A filter that isolates GUI-only panels should show only their settings.
  // Keep the unfiltered project choices in the draft owner for when it returns.
  const viewsOnly =
    managing &&
    panels.length > 0 &&
    !panels.some(({ entry: { startup } }) => startup?.hasConsole && startup.packageDigest);
  const showTerminalStartup = Boolean(
    managing && !viewsOnly && consoles.length && window.codeshell.panelConsolePreference,
  );
  const singleMatch = !managing && search && filtered.length === 1 ? filtered[0] : undefined;
  const clearSearch = () => {
    setQuery("");
    searchRef.current?.focus();
  };
  const noResults = !retained.length && filtered.length === 0 && (
    <div className="py-8 text-center">
      <Search className="mx-auto mb-3 size-5 text-muted-foreground/60" aria-hidden="true" />
      <p className="text-sm font-medium text-foreground">
        {t(lookup ? "panels.launcher.noTabs" : "panels.launcher.noResults")}
      </p>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {t(offerPicker ? "panels.launcher.pickCLI" : "panels.launcher.noResultsHint")}
      </p>
      <Button type="button" variant="link" onClick={clearSearch} disabled={!active}>
        {t("panels.launcher.clearSearch")}
      </Button>
    </div>
  );

  return (
    <section
      ref={launcherRef}
      data-panel-launcher=""
      onKeyDownCapture={guardPanelActivation}
      onKeyUpCapture={guardPanelActivation}
      onKeyDown={(event) => {
        if (active && searchRef.current && !ime.ownsKey(event))
          navigateResults(event, searchRef.current);
      }}
      aria-label={t("panels.area.launcherTitle")}
      aria-hidden={!active || undefined}
      inert={!active || undefined}
      className="@container/panel-launcher flex min-h-0 min-w-0 flex-1 scroll-pt-10 flex-col overflow-y-auto bg-muted/15"
    >
      <div className="mx-auto w-full max-w-3xl space-y-5 px-3 pb-8 pt-4 @min-[420px]/panel-launcher:px-5 @min-[600px]/panel-launcher:px-8 @min-[600px]/panel-launcher:pt-7">
        <div className="space-y-2">
          <div role="search" className="relative mx-auto w-full max-w-xl">
            <label htmlFor={`${id}-search`} className="sr-only">
              {searchLabel}
            </label>
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              ref={searchRef}
              {...ime.handlers}
              id={`${id}-search`}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (ime.ownsKey(event)) {
                  // The search input's native Escape clears even the confirmed
                  // prefix. Let the IME cancel just its in-progress text.
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                  return;
                }
                if (
                  !active ||
                  event.defaultPrevented ||
                  event.repeat ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey
                )
                  return;
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                } else if (event.key === "Escape" && managing) {
                  event.preventDefault();
                  event.stopPropagation();
                  toggleSettings();
                } else if (event.key === "Enter" && singleTab) {
                  event.preventDefault();
                  event.stopPropagation();
                  singleTab.run();
                } else if (event.key === "Enter" && singleMatch && !busy) {
                  event.preventDefault();
                  event.stopPropagation();
                  onPick(singleMatch.entry.key);
                }
              }}
              placeholder={searchLabel}
              disabled={!active}
              autoComplete="off"
              spellCheck={false}
              aria-controls={`${id}-results`}
              aria-keyshortcuts="ArrowDown ArrowUp"
              className="h-11 rounded-xl bg-background pl-10 pr-11 shadow-sm [&::-webkit-search-cancel-button]:appearance-none"
            />
            {query && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("panels.launcher.clearSearch")}
                title={t("panels.launcher.clearSearch")}
                onClick={clearSearch}
                disabled={!active}
                className="absolute right-1.5 top-1/2 size-8 -translate-y-1/2 rounded-lg text-muted-foreground"
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </div>
          <div className="mx-auto flex w-full max-w-xl flex-wrap items-center justify-end gap-2">
            {hasSettings && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!active}
                data-panel-startup-settings=""
                aria-label={managing ? t("panels.launcher.backToPanels") : undefined}
                aria-controls={`${id}-results`}
                onClick={toggleSettings}
                className="mr-auto h-7 gap-1.5 rounded-lg px-2 text-xs text-primary"
              >
                {managing ? <ArrowLeft aria-hidden="true" /> : <Settings2 aria-hidden="true" />}
                {showTerminalStartup ? (
                  <>
                    <span className="@min-[344px]/panel-launcher:hidden">
                      {t("panels.launcher.backShort")}
                    </span>
                    <span className="hidden @min-[344px]/panel-launcher:inline">
                      {t("panels.launcher.backToPanels")}
                    </span>
                  </>
                ) : (
                  t(managing ? "panels.launcher.backToPanels" : "panels.launcher.startupSettings")
                )}
              </Button>
            )}
            {showTerminalStartup && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-console-jump=""
                disabled={!active}
                aria-controls={`${id}-terminal-startup`}
                className="h-7 gap-1 rounded-lg px-1.5 text-xs text-primary"
                onClick={() => {
                  const settings = terminalStartupRef.current;
                  if (!settings) return;
                  const choice = settings.querySelector<HTMLElement>('[role="combobox"]:enabled');
                  (choice ?? settings).focus({ preventScroll: true });
                  settings.scrollIntoView({ block: "center" });
                }}
              >
                {t("panels.launcher.consoleDefault.title")}
                <ArrowDown aria-hidden="true" className="size-3" />
              </Button>
            )}
            {!managing && canPickConsole && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-panel-launcher-consoles=""
                data-cli-fallback={offerPicker ? "" : undefined}
                disabled={!active}
                onClick={() => onPickConsole?.({ filter: pickerFilter })}
                className="mr-auto h-7 gap-1.5 rounded-lg px-2 text-xs text-primary"
              >
                <SquareTerminal aria-hidden="true" />
                {t("panels.terminal.panelMenu")}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-panel-launcher-refresh=""
              disabled={!active || busy}
              aria-busy={busy || undefined}
              aria-label={t("panels.launcher.refreshPanels")}
              onClick={catalog.refresh}
              title={t("panels.launcher.refreshPanels")}
              className="h-7 gap-1.5 rounded-lg px-2 text-xs text-muted-foreground"
            >
              {busy ? (
                <LoaderCircle
                  className="size-3.5 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden="true" />
              )}
              <span
                className={
                  showTerminalStartup
                    ? "hidden @min-[520px]/panel-launcher:inline"
                    : "hidden @min-[420px]/panel-launcher:inline"
                }
              >
                {t("panels.launcher.refreshPanels")}
              </span>
            </Button>
          </div>
          {(singleTab || (singleMatch && !busy)) && (
            <p className="text-center text-xs text-muted-foreground">
              {t(singleTab ? "panels.launcher.enterToReturn" : "panels.launcher.enterToOpen")}
            </p>
          )}
          {search && filtered.length + retained.length > 1 && (
            <p className="text-center text-xs text-muted-foreground">
              {t("panels.launcher.navigateResults")}
            </p>
          )}
        </div>

        <div id={`${id}-results`} className="space-y-8">
          {catalog.loading && (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {t("panels.launcher.catalogLoading")}
            </div>
          )}
          {catalog.error && (
            <div
              role="alert"
              className="space-y-2 rounded-xl border border-status-err/25 bg-background p-4"
            >
              <p className="break-words text-xs leading-relaxed text-status-err [overflow-wrap:anywhere]">
                {t("panels.launcher.catalogError", { error: catalog.error })}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!active || catalog.loading}
                onClick={catalog.refresh}
              >
                {t("panels.common.retry")}
              </Button>
            </div>
          )}
          {search && (available.length > 0 || (!catalog.loading && !catalog.error)) && (
            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
              {t("panels.launcher.resultCount", { count: filtered.length + retained.length })}
            </div>
          )}
          {retained.length > 0 && (
            <PanelLauncherTerminals
              tabs={retained}
              showAll={
                lookup
                  ? undefined
                  : () => {
                      setPickerQuery("CLI ");
                      searchRef.current?.focus();
                    }
              }
            />
          )}
          {available.length === 0 ? (
            catalog.loading || catalog.error ? null : (
              <div role="status" className="rounded-xl border border-dashed border-border/70 p-6">
                <p className="text-sm font-medium text-foreground">{t("panels.launcher.empty")}</p>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                  {t("panels.launcher.emptyHint")}
                </p>
              </div>
            )
          ) : managing && projectPath ? (
            <section data-panel-launcher-group="startup" aria-labelledby={`${id}-startup`}>
              <PanelStartupList
                titleId={`${id}-startup`}
                projectPath={projectPath}
                panels={active ? panels : []}
                onOpen={active && !busy ? onOpenStartupViews : undefined}
                onPickConsole={
                  active && !busy && canPickConsole
                    ? (appId) => onPickConsole?.({ appId })
                    : undefined
                }
              >
                {noResults}
                {consoles.length > 0 && (
                  <div
                    id={`${id}-terminal-startup`}
                    ref={terminalStartupRef}
                    tabIndex={-1}
                    hidden={!showTerminalStartup}
                    className="mt-4"
                  >
                    <PanelConsoleDefault
                      projectPath={projectPath}
                      choices={consoles}
                      active={active && showTerminalStartup}
                    />
                  </div>
                )}
              </PanelStartupList>
            </section>
          ) : noResults ? (
            noResults
          ) : (
            <>
              {panels.length > 0 && (
                <section data-panel-launcher-group="panels" aria-labelledby={`${id}-panels`}>
                  <div className="mb-2 flex min-h-7 items-center gap-2">
                    <h2
                      id={`${id}-panels`}
                      className="min-w-0 text-sm font-semibold text-foreground"
                    >
                      {t("panels.launcher.myPanels")}
                      <span className="ml-1.5 text-xs font-normal tabular-nums text-muted-foreground">
                        {panels.length}
                      </span>
                    </h2>
                    {tools.length > 0 && (
                      <Button
                        data-launcher-jump-tools=""
                        type="button"
                        variant="ghost"
                        className="h-7 gap-1 px-1.5 text-xs text-muted-foreground"
                        aria-controls={`${id}-tools`}
                        disabled={!active}
                        onClick={() => {
                          toolsRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
                          toolsRef.current?.scrollIntoView({ block: "nearest" });
                        }}
                      >
                        {t("panels.launcher.tools")}
                        <ArrowDown aria-hidden="true" className="size-3" />
                      </Button>
                    )}
                    {projectPath && (
                      <span
                        className={`ml-auto w-18 shrink-0 text-center text-xs text-muted-foreground ${onOpenWindow ? "mr-11" : "mr-1"}`}
                      >
                        {t("panels.launcher.autoOpen")}
                      </span>
                    )}
                  </div>
                  <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-background shadow-sm">
                    {panels.map(({ entry, title }) => {
                      const Icon = entry.icon;
                      const opening = openingWindowKinds?.has(entry.key) === true;
                      return (
                        <div key={entry.key} className="flex min-w-0 items-center py-1 pl-1 pr-1">
                          <Button
                            type="button"
                            variant="ghost"
                            data-panel-launcher-kind={entry.key}
                            data-panel-menu-kind={entry.key}
                            onClick={() => onPick(entry.key)}
                            disabled={!active}
                            title={title}
                            className="h-auto min-h-13 min-w-0 flex-1 justify-start gap-2.5 whitespace-normal rounded-lg p-2 text-left hover:bg-primary/5"
                          >
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/8 text-primary">
                              <Icon aria-hidden="true" />
                            </span>
                            <span className="min-w-0 flex-1 break-words text-sm leading-5 text-foreground [overflow-wrap:anywhere]">
                              {title}
                              {entry.owner.kind === "panel-app" && (
                                <bdi className="block text-xs font-normal text-muted-foreground">
                                  {entry.owner.appId}
                                </bdi>
                              )}
                            </span>
                          </Button>
                          {projectPath && entry.owner.kind === "panel-app" && (
                            <PanelStartupToggle
                              key={JSON.stringify([projectPath, entry.owner.appId])}
                              projectPath={projectPath}
                              appId={entry.owner.appId}
                              title={title}
                              compact
                              disabled={!active}
                            />
                          )}
                          {onOpenWindow && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-panel-launcher-window-kind={entry.key}
                              aria-label={t("panels.launcher.openWindowFor", { title })}
                              title={t("panels.area.openWindow")}
                              aria-busy={opening || undefined}
                              disabled={!active || opening}
                              onClick={() => {
                                if (active) onOpenWindow(entry.key);
                              }}
                              className="size-10 shrink-0 p-0 text-muted-foreground hover:bg-primary/5 hover:text-primary"
                            >
                              {opening ? (
                                <LoaderCircle
                                  className="size-3.5 animate-spin motion-reduce:animate-none"
                                  aria-hidden="true"
                                />
                              ) : (
                                <SquareArrowOutUpRight className="size-4" aria-hidden="true" />
                              )}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
              {tools.length > 0 && (
                <section
                  ref={toolsRef}
                  data-panel-launcher-group="tools"
                  aria-labelledby={`${id}-tools`}
                >
                  <h2 id={`${id}-tools`} className="mb-3 text-sm font-semibold text-foreground">
                    {t("panels.launcher.tools")}
                  </h2>
                  <div className="grid min-w-0 grid-cols-2 gap-2 @min-[560px]/panel-launcher:grid-cols-3">
                    {tools.map(({ entry, title }) => {
                      const Icon = entry.icon;
                      return (
                        <Button
                          key={entry.key}
                          type="button"
                          variant="outline"
                          data-panel-launcher-kind={entry.key}
                          data-panel-menu-kind={entry.key}
                          onClick={() => onPick(entry.key)}
                          disabled={!active}
                          title={title}
                          className="h-auto min-h-12 min-w-0 justify-start gap-2 whitespace-normal rounded-lg border-border/65 bg-background p-2 text-left shadow-sm hover:border-primary/30 hover:bg-primary/5"
                        >
                          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted/65 text-muted-foreground">
                            <Icon aria-hidden="true" />
                          </span>
                          <span className="min-w-0 max-w-full flex-1 break-words text-sm leading-5 text-foreground [overflow-wrap:anywhere]">
                            {title}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
