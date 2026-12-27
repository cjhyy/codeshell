import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Command as CommandIcon } from "lucide-react";
import type { ViewMode, PanelTab } from "../view";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { useT } from "../i18n/I18nProvider";
import { translate } from "../i18n/translate";
import { loadUILanguage } from "../uiLanguage";
import { SearchDialog } from "./SearchDialog";
import { ACTIVITY_PAGES } from "../activity/activityPages";
import { formatModifierShortcut } from "../keyboardShortcutHints";

export interface PaletteCommand {
  id: string;
  label: string;
  hint?: string;
  detail?: string;
  terminal?: { prefix: string; number: number; aliases: string[]; owner?: string };
  run: () => void;
}

export function filterPaletteCommands(commands: PaletteCommand[], query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return commands.filter((item) => !item.terminal?.owner);
  // A terminal can have a custom name, a localized panel title and an ID.
  // Match the displayed tab number exactly, so #1 never selects #10.
  const cli = /^cli\s+(.+)$/u.exec(q)?.[1];
  const elsewhere = cli?.startsWith("@") ?? false;
  const target = elsewhere ? cli?.slice(1).trim() : cli;
  const number = target?.match(/(?:^|\s(?:·\s)?)#(\d+)$/u);
  const name = target?.slice(0, number?.index).trim();
  return commands.filter((command) => {
    const tab = command.terminal;
    if (tab?.owner && q === "cli") return true;
    if (Boolean(tab?.owner) !== elsewhere) return false;
    if (number && String(tab?.number) !== number[1]) return false;
    if (cli && tab) {
      return (
        !name ||
        !!tab.owner?.toLowerCase().includes(name) ||
        tab.aliases.some((alias) => alias.toLowerCase().includes(name))
      );
    }
    return (
      command.label.toLowerCase().includes(q) ||
      command.detail?.toLowerCase().includes(q) ||
      command.hint?.toLowerCase().includes(q)
    );
  });
}

interface Props {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
}

export function CommandPalette({ open, onClose, commands }: Props) {
  const { t } = useT();
  const [filter, setFilter] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) setFilter("");
  }, [open]);
  const filtered = useMemo(() => filterPaletteCommands(commands, filter), [commands, filter]);

  return (
    <SearchDialog
      open={open}
      onClose={onClose}
      title={t("panels.palette.title")}
      inputRef={inputRef}
    >
      <Command
        label={t("panels.palette.title")}
        shouldFilter={false}
        vimBindings={false}
        className="min-h-0 rounded-none bg-transparent"
      >
        <CommandInput
          ref={inputRef}
          className="h-12 text-sm"
          value={filter}
          placeholder={t("panels.palette.typeCommand")}
          onValueChange={setFilter}
        />
        <CommandList label={t("panels.palette.results")} className="min-h-0 max-h-[55vh] p-2">
          {filtered.length === 0 ? (
            <div
              role="status"
              className="cs-search-state flex flex-col items-center gap-3 px-4 py-10 text-center text-sm text-muted-foreground"
            >
              <CommandIcon className="size-6 opacity-60" aria-hidden />
              {t("panels.palette.noMatch")}
            </div>
          ) : (
            filtered.map((command) => (
              <CommandItem
                key={command.id}
                value={command.id}
                className="min-w-0 justify-between gap-3 rounded-lg px-3 py-2.5 text-sm"
                onSelect={() => {
                  command.run();
                  onClose();
                }}
              >
                <span className="min-w-0 truncate font-medium" title={command.label}>
                  {command.label}
                </span>
                {command.detail && (
                  <bdi
                    className="ml-auto flex min-w-0 max-w-[45%] shrink-0 text-xs text-muted-foreground"
                    title={command.detail}
                  >
                    {command.terminal ? (
                      <>
                        <span className="truncate">{command.terminal.prefix}</span>
                        <span className="shrink-0 whitespace-pre tabular-nums">
                          {" · #" + command.terminal.number}
                        </span>
                      </>
                    ) : (
                      <span className="truncate">{command.detail}</span>
                    )}
                  </bdi>
                )}
                {command.hint ? (
                  <kbd className="shrink-0 rounded border border-border/70 bg-background/60 px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground">
                    {command.hint}
                  </kbd>
                ) : (
                  <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                )}
              </CommandItem>
            ))
          )}
        </CommandList>
      </Command>
    </SearchDialog>
  );
}

/** Build the standard command set the palette exposes. */
export function buildCommands(opts: {
  setViewMode: (v: ViewMode) => void;
  openPanel: (t: PanelTab) => void;
  panelApps?: { appId: string; title: string; run: () => void }[];
  openPanelPicker?: () => void;
  openStartupSettings?: () => void;
  panelTerminals?: ReturnType<
    typeof import("../panels/panelTerminalNavigation").panelTerminalChoices
  >;
  otherTerminals?: ReturnType<typeof import("../panels/otherPanelTerminals").otherPanelTerminals>;
  gitReviewAvailable?: boolean;
  localRuntime?: boolean;
  taskInboxEnabled?: boolean;
  toggleSidebar: () => void;
  toggleInspector: () => void;
  openSearch: () => void;
}): PaletteCommand[] {
  const { setViewMode, openPanel, toggleSidebar, toggleInspector, openSearch } = opts;
  // buildCommands is a plain function called inline from App's render (no hook
  // access here). Translate against the active stored language so labels follow
  // the language switch on the next render.
  const lang = loadUILanguage();
  const tt = (key: string) => translate(lang, key);
  const platform = globalThis.window?.codeshell?.platform;
  const isMac = platform === "darwin";
  const terminalDetail = (tab: { appId: string; name: string; number: number; owner?: string }) => {
    const prefix = (tab.owner ? "CLI @" : "CLI ") + tab.appId;
    const title = opts.panelApps?.find((app) => app.appId === tab.appId)?.title;
    const aliases = [tab.name, tab.appId];
    if (title) aliases.push(title);
    return {
      detail: prefix + " · #" + tab.number,
      terminal: { prefix, number: tab.number, aliases, owner: tab.owner },
    };
  };
  const commands: PaletteCommand[] = [
    { id: "go.chat", label: tt("panels.palette.openChat"), run: () => setViewMode("chat") },
    {
      id: "go.files",
      label: tt("panels.palette.openFiles"),
      run: () => openPanel("files"),
    },
    {
      id: "go.browser",
      label: tt("panels.palette.openBrowser"),
      run: () => openPanel("browser"),
    },
    ...(opts.gitReviewAvailable
      ? [
          {
            id: "go.review",
            label: tt("panels.palette.openReview"),
            run: () => openPanel("review"),
          },
        ]
      : []),
    {
      id: "go.terminal",
      label: tt("panels.palette.openTerminal"),
      run: () => openPanel("terminal"),
    },
    {
      id: "go.quickChat",
      label: tt("panels.palette.openQuickChat"),
      run: () => openPanel("quickChat"),
    },
    ...(opts.localRuntime === false ? [] : (opts.panelApps ?? [])).map((panel) => ({
      id: "go.panel." + panel.appId,
      label: translate(lang, "panels.palette.openPanelApp", { name: panel.title }),
      detail: panel.appId,
      run: panel.run,
    })),
    ...(opts.localRuntime === false ? [] : (opts.panelTerminals ?? [])).map((tab) => ({
      id: "go.panelTerminal." + tab.id,
      label: translate(lang, "panels.palette.switchPanelTerminal", { name: tab.name }),
      ...terminalDetail(tab),
      run: tab.run,
    })),
    ...(opts.localRuntime !== false && opts.openPanelPicker
      ? [
          {
            id: "go.panelPicker",
            label: tt("panels.palette.openPanelPicker"),
            detail: "Panel CLI",
            run: opts.openPanelPicker,
          },
        ]
      : []),
    ...(opts.localRuntime === true ? (opts.otherTerminals ?? []) : []).map((tab) => ({
      id: "go.otherTerminal." + tab.id,
      label: translate(lang, "panels.palette.switchPanelConversation", {
        owner: tab.owner,
        name: tab.name,
      }),
      ...terminalDetail(tab),
      run: tab.run,
    })),
    ...(opts.localRuntime !== false && opts.openStartupSettings
      ? [
          {
            id: "go.panelStartup",
            label: tt("panels.palette.openStartupSettings"),
            detail: "Panel startup",
            run: opts.openStartupSettings,
          },
        ]
      : []),
    ...ACTIVITY_PAGES.filter(
      (entry) => entry.page !== "task_inbox" || opts.taskInboxEnabled !== false,
    ).map(({ page, label }) => ({
      id: page === "task_inbox" ? "go.taskInbox" : `go.${page}`,
      label: tt(label),
      run: () => setViewMode(page),
    })),
    // 扩展并入设置中心(双门收口)— palette 直达设置页,扩展在其左侧导航里。
    {
      id: "go.settings",
      label: tt("panels.palette.openSettings"),
      run: () => setViewMode("settings_page"),
    },
    {
      id: "toggle.sidebar",
      label: tt("panels.palette.toggleSidebar"),
      hint: formatModifierShortcut(platform, "B"),
      run: toggleSidebar,
    },
    {
      id: "toggle.inspector",
      label: tt("activity.inspectSession"),
      // This accelerator belongs to the native menu, installed only on macOS.
      hint: isMac ? formatModifierShortcut(platform, "I") : undefined,
      run: toggleInspector,
    },
    {
      id: "search.open",
      label: tt("panels.palette.searchTranscript"),
      hint: formatModifierShortcut(platform, "F"),
      run: openSearch,
    },
    {
      id: "window.new",
      label: tt("panels.palette.newWindow"),
      hint: isMac ? formatModifierShortcut(platform, "Shift+N") : undefined,
      run: () => {
        void window.codeshell.newWindow();
      },
    },
  ];
  return opts.localRuntime === false
    ? commands.filter(
        (command) =>
          ![
            "go.files",
            "go.browser",
            "go.review",
            "go.terminal",
            "go.quickChat",
            "toggle.inspector",
          ].includes(command.id),
      )
    : commands;
}
