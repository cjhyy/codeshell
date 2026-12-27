import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { ChevronDown, LoaderCircle, SquareTerminal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useT } from "../i18n/I18nProvider";
import { usePanelCatalogState } from "./PanelCatalogContext";
import { PanelTerminalPicker } from "./panelTerminalNavigation";
import type { ConsoleMenuChoice } from "./panelConsoleChoices";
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
  const selection = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (picker?.open) {
      selection.current = null;
      refresh();
    }
  }, [picker?.open, refresh]);
  useLayoutEffect(
    () => () => {
      selection.current = null;
    },
    [project],
  );
  useEffect(() => {
    if (launch === "failed") trigger.current?.focus();
  }, [launch]);
  const full = tabs.length >= MAX_TERMINALS;
  // This section only activates a tab. A restored or stopped console can be
  // inspected even if the package is now disabled or the terminal limit is reached.
  const otherTabs = tabs.flatMap(({ id, name, panelAppId }, index) => {
    if (!panelAppId || id === activeId) return [];
    const choice = choices.find((item) => item.appId === panelAppId);
    return [
      {
        id,
        number: index + 1,
        connection: connections.get(id) ?? ("connecting" as const),
        title: name || choice?.title || panelAppId,
        icon: choice?.icon ?? SquareTerminal,
      },
    ];
  });
  const empty = !choices.length && !otherTabs.length;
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
        className="max-h-[min(var(--radix-dropdown-menu-content-available-height),40rem)] w-[min(18rem,calc(100vw-2rem))]"
        onCloseAutoFocus={(event) => {
          // A second console inserts a new row above the pointer. Wait until
          // the popup releases focus before moving those rows so the closing
          // menu cannot take keyboard input back from xterm.
          const select = selection.current;
          selection.current = null;
          if (!select) return;
          event.preventDefault();
          const button = trigger.current;
          if (button?.isConnected && !button.closest("[hidden],[inert],[data-panel-active=false]"))
            select();
        }}
      >
        {otherTabs.length > 0 && (
          <div className="mb-1 border-b pb-1">
            <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
              {t("panels.terminal.panelSwitch")}
            </div>
            {otherTabs.map((tab) => (
              <DropdownMenuItem
                key={tab.id}
                textValue={tab.title}
                onSelect={() => {
                  selection.current = () => onSwitch(tab.id);
                }}
              >
                <tab.icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{tab.title}</span>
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
        {choices.length > 0 && (
          <div className="mb-1 border-b px-2 pb-2 pt-1 text-xs text-muted-foreground">
            <div>{t(full ? "panels.terminal.panelLimit" : "panels.terminal.panelHint")}</div>
            <div className="mt-1 break-all font-mono" dir="auto">
              {project}
            </div>
          </div>
        )}
        {!full &&
          choices.map((choice) => (
            <DropdownMenuItem
              key={choice.appId}
              onSelect={() => {
                selection.current = () => onCreate(choice);
              }}
            >
              <choice.icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <div className="truncate">{choice.title}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {choice.appId} · {choice.version}
                </div>
              </div>
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
