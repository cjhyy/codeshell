import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, LoaderCircle, Search, SquareTerminal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useT } from "../i18n/I18nProvider";
import { usePanelCatalogState } from "./PanelCatalogContext";
import { PanelTerminalPicker, terminalSearch } from "./panelTerminalNavigation";
import { usePanelTextComposition } from "./usePanelComposition";
import { panelDirectoryLabel, type ConsoleMenuChoice } from "./panelConsoleChoices";
import { MAX_TERMINALS, type TerminalEntry } from "./terminalTabsState";

export type PanelConsoleConnection = "running" | "disconnected";

interface Props {
  project: string;
  choices: readonly ConsoleMenuChoice[];
  tabs: readonly TerminalEntry[];
  connections: ReadonlyMap<string, PanelConsoleConnection>;
  activeId: string | null;
  launch: "idle" | "checking" | "failed";
  onSwitch: (id: string) => void;
  onCreate: (choice: ConsoleMenuChoice) => void;
}

export function PanelTerminalMenu({
  project,
  choices,
  tabs,
  connections,
  activeId,
  launch,
  onSwitch,
  onCreate,
}: Props) {
  const { t } = useT();
  const { refresh } = usePanelCatalogState();
  const picker = useContext(PanelTerminalPicker);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState("");
  const ime = usePanelTextComposition(setFilter);
  const query = ime.confirmed ?? filter;
  const matches = terminalSearch(query);
  const selection = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (picker?.open) {
      selection.current = null;
      refresh();
    }
  }, [picker?.open, refresh]);
  useLayoutEffect(() => {
    setFilter("");
    return () => {
      selection.current = null;
    };
  }, [project]);
  const requested = picker?.initialFilter;
  const initialFilter = requested && ("appId" in requested ? requested.appId : requested.filter);
  // Until the user edits this ID, never match a longer ID or a similar title.
  // Offer a return to the current sub-tab too when arriving from settings.
  const exactId =
    requested && "appId" in requested && requested.appId === query ? requested.appId : null;
  useLayoutEffect(() => {
    if (initialFilter) setFilter(initialFilter);
  }, [initialFilter]);
  useEffect(() => {
    if (launch === "failed") trigger.current?.focus();
  }, [launch]);
  const full = tabs.length >= MAX_TERMINALS;
  // This section only activates a tab. A restored or stopped console can be
  // inspected even if the package is now disabled or the terminal limit is reached.
  const otherTabs = tabs.flatMap(({ id, name, panelAppId }, index) => {
    if (!panelAppId || (id === activeId && !exactId)) return [];
    const choice = choices.find((item) => item.appId === panelAppId);
    return [
      {
        id,
        appId: panelAppId,
        number: index + 1,
        matches: exactId
          ? panelAppId === exactId
          : matches(index + 1, [name ?? "", panelAppId, choice?.title ?? ""]),
        connection: connections.get(id) ?? ("connecting" as const),
        title: name || choice?.title || panelAppId,
        icon: choice?.icon ?? SquareTerminal,
      },
    ];
  });
  const empty = !choices.length && !otherTabs.length;
  const visibleTabs = otherTabs.filter((tab) => tab.matches);
  const visibleChoices = choices.filter((choice) =>
    exactId
      ? choice.appId === exactId
      : matches(null, [choice.title, choice.appId, choice.version]),
  );
  useEffect(() => {
    if (picker?.open && (empty || launch === "checking")) picker.onOpenChange(false);
  }, [empty, launch, picker]);
  if (empty) return null;
  return (
    <DropdownMenu
      open={picker?.open}
      onOpenChange={(open) => {
        if (picker) picker.onOpenChange(open);
        else if (open) {
          selection.current = null;
          refresh();
        }
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          ref={trigger}
          aria-haspopup="dialog"
          type="button"
          disabled={launch === "checking"}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          {launch === "checking" && (
            <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
          )}
          {t("panels.terminal.panelMenu")}
          <ChevronDown aria-hidden="true" size={12} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        alignOffset={-24}
        role="dialog"
        aria-label={t("panels.terminal.panelMenu")}
        aria-orientation={undefined}
        className="flex max-h-[min(var(--radix-dropdown-menu-content-available-height),40rem)] w-[min(18rem,calc(100vw-2rem))] flex-col overflow-hidden"
        onKeyDownCapture={(event) => {
          if (event.target === input.current || ime.ownsKey(event)) return;
          // Holding Enter while moving out of the search field must never
          // activate a newly focused package.
          if (event.key === "Enter" && event.repeat) {
            event.preventDefault();
            event.stopPropagation();
          }
          if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            event.stopPropagation();
            input.current?.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229 || ime.confirmed !== undefined) {
            event.preventDefault();
          } else if (document.activeElement === input.current && filter) {
            event.preventDefault();
            setFilter("");
          }
        }}
        onCloseAutoFocus={(event) => {
          // A second console inserts a new row above the pointer. Wait until
          // the popup releases focus before moving those rows so the closing
          // menu cannot take keyboard input back from xterm.
          const select = selection.current;
          selection.current = null;
          setFilter("");
          if (!select) return;
          event.preventDefault();
          const button = trigger.current;
          if (button?.isConnected && !button.closest("[hidden],[inert],[data-panel-active=false]"))
            select();
        }}
      >
        <label className="mb-1 flex shrink-0 items-center gap-2 rounded-lg border bg-background px-2 py-1.5 text-xs text-muted-foreground focus-within:border-primary">
          <Search aria-hidden="true" className="size-3.5 shrink-0" />
          <input
            ref={input}
            autoFocus={Boolean(initialFilter)}
            type="search"
            autoComplete="off"
            spellCheck={false}
            aria-label={t("panels.terminal.filterConsoles")}
            placeholder={t("panels.terminal.filterConsoles")}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            {...ime.handlers}
            onKeyDown={(event) => {
              // Keep text editing separate from Radix menu typeahead.
              event.stopPropagation();
              if (ime.ownsKey(event)) return;
              if (!["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) return;
              event.preventDefault();
              const rows = results.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
              if (!rows?.length) return;
              const last = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey);
              const next = rows[last ? rows.length - 1 : 0]!;
              next.focus({ preventScroll: true });
              next.scrollIntoView({ block: "nearest" });
            }}
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
          />
          {!filter && (
            <kbd aria-hidden="true" className="text-muted-foreground">
              /
            </kbd>
          )}
        </label>
        <div
          ref={results}
          role="menu"
          aria-label={t("panels.terminal.panelMenu")}
          className="min-h-0 overflow-y-auto"
        >
          {visibleTabs.length > 0 && (
            <div className="mb-1 border-b pb-1">
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {t("panels.terminal.panelSwitch")}
              </div>
              {visibleTabs.map((tab) => (
                <DropdownMenuItem
                  key={tab.id}
                  textValue={tab.title}
                  onSelect={() => {
                    selection.current = () => onSwitch(tab.id);
                  }}
                >
                  <tab.icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <bdi
                      className={tab.title === tab.appId ? "block break-all" : "block truncate"}
                      title={tab.title}
                    >
                      {tab.title}
                    </bdi>
                    {tab.title !== tab.appId && (
                      <bdi className="block break-all text-xs text-muted-foreground">
                        {tab.appId}
                      </bdi>
                    )}
                  </span>
                  <span
                    className={
                      "inline-flex shrink-0 items-center gap-1 text-xs " +
                      (tab.connection === "running" ? "text-status-ok" : "text-muted-foreground")
                    }
                  >
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                    {t(`panels.terminal.connection.${tab.connection}`)}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {t("panels.terminal.panelTab", { number: tab.number })}
                  </span>
                </DropdownMenuItem>
              ))}
            </div>
          )}
          {choices.length > 0 && (full || visibleChoices.length > 0) && (
            <div className="mb-1 border-b px-2 pb-2 pt-1 text-xs text-muted-foreground">
              <div>{t(full ? "panels.terminal.panelLimit" : "panels.terminal.panelHint")}</div>
              <div className="mt-1 whitespace-pre-wrap break-all font-mono" dir="auto">
                {panelDirectoryLabel(project)}
              </div>
            </div>
          )}
          {!full &&
            visibleChoices.map((choice) => (
              <DropdownMenuItem
                key={choice.appId}
                onSelect={() => {
                  selection.current = () => onCreate(choice);
                }}
              >
                <choice.icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <bdi className="block truncate" title={choice.title}>
                    {choice.title}
                  </bdi>
                  <bdi className="block break-all text-xs text-muted-foreground">
                    {choice.appId} · {choice.version}
                  </bdi>
                </div>
              </DropdownMenuItem>
            ))}
          {!visibleTabs.length && !visibleChoices.length && (
            <div role="status" className="px-2 py-3 text-xs text-muted-foreground">
              {t("panels.terminal.noConsoles")}
            </div>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
