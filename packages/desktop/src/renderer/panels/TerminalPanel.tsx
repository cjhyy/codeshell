import type { SharedTerminalEntry } from "../../shared/pty.js";
import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, Plus, RotateCw, SquareTerminal, X } from "lucide-react";
import { PanelTerminalMenu, type PanelConsoleConnection } from "./PanelTerminalMenu";
import { guardPanelActivation, usePanelComposition } from "./usePanelComposition";
import { useDesktopConsoleStartup } from "./desktopConsoleStartup";
import { PanelTerminalFocus, PanelTerminalPicker } from "./panelTerminalNavigation";
import { panelDirectoryLabel, type ConsoleMenuChoice } from "./panelConsoleChoices";
import { copyText } from "../lib/clipboard";
import { openDocument } from "../chat/openWith";
import {
  Terminal,
  type ITheme,
  type ILink,
  type ILinkProvider,
  type IBufferLine,
} from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { findTerminalLinks, splitPathAndLine } from "./terminalLinks";
import { useT } from "../i18n/I18nProvider";
import { useOptionalConfirm } from "../ui/DialogProvider";
import { PanelTabStrip } from "./PanelTabStrip";
import { nextPanelTabId } from "./panelTabIds";
import { closeTerminals, ptyId } from "./terminalLifecycle";
import {
  addTerminal,
  closeTerminal,
  cycleTerminal,
  MAX_TERMINALS,
  parseTerminalTabsState,
  renameTerminal,
  terminalHistoryKey,
  terminalPtyBase,
  type TerminalTabsState,
} from "./terminalTabsState";

interface Props {
  panelProject?: string | null;
  consoles?: readonly ConsoleMenuChoice[];
  /** Working directory for new shells. */
  cwd: string | null;
  bucket: string;
  /** The dock tab id; a fresh panel's first shell reuses it (legacy pty id). */
  tabId: string;
  /** The conversation's Session, which authorizes a managed-worktree cwd. */
  engineSessionId?: string | null;
  /** Saved sub-terminal list; read once on mount, this panel owns it after. */
  restore?: unknown;
  onRestoreChange?: (state: TerminalTabsState) => void;
  /** The last shell was closed: remove the dock tab (shells are already gone). */
  onCloseTab?: () => void;
}

/**
 * One terminal dock tab holding several shells, like the browser holds pages.
 * Every shell stays mounted (hidden when inactive) so switching keeps xterm.
 */
export function TerminalPanel({
  panelProject,
  consoles = [],
  cwd,
  bucket,
  tabId,
  engineSessionId,
  restore,
  onRestoreChange,
  onCloseTab,
}: Props) {
  const { t } = useT();
  const confirm = useOptionalConfirm();
  const pending = useRef<{ id: string } | null>(null);
  const [launch, setLaunch] = useState<"idle" | "checking" | "failed">("idle");
  useEffect(() => {
    setLaunch("idle");
    return () => {
      pending.current = null;
    };
  }, [bucket, panelProject]);
  const [state, setState] = useState<TerminalTabsState>(
    () => parseTerminalTabsState(restore) ?? { v: 1, terminals: [{ id: tabId }], activeId: tabId },
  );
  const [remoteCatalog, setRemoteCatalog] = useState<{
    cwd: string | null;
    entries: SharedTerminalEntry[];
  }>();
  const [remoteId, setRemoteId] = useState<string>();
  const remoteEntries = remoteCatalog?.cwd === cwd ? remoteCatalog.entries : [];
  const selectedRemote = remoteEntries.find((entry) => entry.id === remoteId);
  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      if (!window.codeshell.ptyRemoteList) return;
      const request = ++revision;
      void window.codeshell.ptyRemoteList(cwd ?? undefined).then(
        (entries) => {
          if (request === revision) setRemoteCatalog({ cwd, entries });
        },
        () => {
          if (request === revision) setRemoteCatalog({ cwd, entries: [] });
        },
      );
    };
    setRemoteId(undefined);
    const off = window.codeshell.onPtyRemoteCatalogChanged?.(refresh);
    refresh();
    return () => {
      revision++;
      off?.();
    };
  }, [cwd]);
  const stateRef = useRef(state);
  stateRef.current = state;
  const startup = useDesktopConsoleStartup(bucket, tabId, panelProject, stateRef, setState);
  // The menu and the active view share the same PTY events. Neither
  // connection state nor process data belongs to the persisted tab layout.
  const [connections, setConnections] = useState(() => new Map<string, PanelConsoleConnection>());
  const reportConnection = (id: string, value?: PanelConsoleConnection) => {
    setConnections((previous) => {
      if (previous.get(id) === value) return previous;
      const next = new Map(previous);
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  };
  const reportRef = useRef(onRestoreChange);
  reportRef.current = onRestoreChange;
  const closeTabRef = useRef(onCloseTab);
  closeTabRef.current = onCloseTab;
  // Skip echoing back exactly what the dock already saved.
  const reportedRef = useRef(JSON.stringify(restore ?? null));
  useEffect(() => {
    if (state.terminals.length === 0) return;
    const serialized = JSON.stringify(state);
    if (serialized === reportedRef.current) return;
    reportedRef.current = serialized;
    reportRef.current?.(state);
  }, [state]);

  const confirmBusy = (programs: string[]) =>
    confirm({
      title: t("panels.terminal.closeBusyTitle"),
      message: t("panels.terminal.closeBusyMessage", { programs: programs.join(", ") }),
      confirmLabel: t("panels.terminal.closeBusyConfirm"),
      destructive: true,
    });

  const close = async (id: string) => {
    if (!(await closeTerminals(bucket, [id], confirmBusy))) return;
    startup.cancel(id);
    if (pending.current?.id === id) {
      pending.current = null;
      setLaunch("idle");
    }
    const next = closeTerminal(stateRef.current, id);
    if (next.terminals.length === 0 && closeTabRef.current) {
      closeTabRef.current();
      return;
    }
    setState((s) => closeTerminal(s, id));
  };
  // Move keyboard focus into a shell only when the user picked it by pointer,
  // Ctrl+Tab or "+". Arrow keys in the strip keep focus on the strip.
  const [focusTarget, setFocusTarget] = useState<{ id: string; n: number } | null>(null);
  const focusShell = (id: string | null) => {
    if (id) setFocusTarget((prev) => ({ id, n: (prev?.n ?? 0) + 1 }));
  };
  const navigation = React.useContext(PanelTerminalFocus);
  const picker = React.useContext(PanelTerminalPicker);
  const activity = picker?.activity;
  const active = selectedRemote ? null : state.activeId;
  React.useLayoutEffect(
    () => activity?.publish({ active, connections }),
    [activity, active, connections],
  );
  useEffect(() => {
    if (!navigation || navigation.target.dockId !== tabId) return;
    navigation.consume();
    if ("picker" in navigation.target) {
      picker?.onOpenChange(true);
      return;
    }
    const { id, appId } = navigation.target;
    if (!stateRef.current.terminals.some((item) => item.id === id && item.panelAppId === appId))
      return;
    setRemoteId(undefined);
    setState((s) => ({ ...s, activeId: id }));
    focusShell(id);
  }, [navigation, tabId, picker]);
  const pointerActivate = useRef(false);
  const add = () => {
    const current = stateRef.current;
    if (current.terminals.length >= MAX_TERMINALS) return;
    const id = nextPanelTabId(
      "terminal",
      current.terminals.map((e) => ({ id: e.id, kind: "terminal" })),
    );
    setRemoteId(undefined);
    setState((s) => addTerminal(s, id));
    focusShell(id);
  };

  // Manual launch uses the current selection. Automatic requests go through
  // a separate Main check. A restored TerminalView alone is attach-only.
  const openPanel = async (choice: ConsoleMenuChoice, reopenId?: string) => {
    const current = stateRef.current;
    if (!panelProject || pending.current) return false;
    if (
      reopenId
        ? !current.terminals.some(
            (item) => item.id === reopenId && item.panelAppId === choice.appId,
          )
        : current.terminals.length >= MAX_TERMINALS
    )
      return false;
    // Reuse this tab only after a manual click. Main refuses a launch when
    // its PTY is still live, including a temporary reattachment failure.
    const id =
      reopenId ??
      nextPanelTabId(
        "terminal",
        current.terminals.map((item) => ({ id: item.id, kind: "terminal" })),
      );
    const sessionId = ptyId(bucket, id);
    const request = { id };
    pending.current = request;
    setLaunch("checking");
    try {
      const started = await window.codeshell.ptyStart({
        sessionId,
        cwd: panelProject,
        panelConsole: { appId: choice.appId, packageDigest: choice.packageDigest },
      });
      if (!started.ok) {
        if (pending.current === request) setLaunch("failed");
        return false;
      }
      if (
        pending.current !== request ||
        (!reopenId && stateRef.current.terminals.length >= MAX_TERMINALS)
      ) {
        await window.codeshell.ptyKill(sessionId);
        return false;
      }
      setLaunch("idle");
      if (!reopenId) {
        setRemoteId(undefined);
        setState((previous) => addTerminal(previous, id, choice));
        focusShell(id);
      }
      return true;
    } catch {
      if (pending.current === request) setLaunch("failed");
      return false;
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };

  const title = t("panels.terminal.title");
  const many = state.terminals.length > 1;
  const ime = usePanelComposition();
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      {...ime.handlers}
      onKeyUpCapture={guardPanelActivation}
      onKeyDownCapture={(event) => {
        guardPanelActivation(event);
        if (!event.ctrlKey || event.altKey || event.metaKey || event.key !== "Tab" || !many) return;
        if (ime.ownsKey(event)) return;
        if (!(event.target instanceof HTMLElement) || !event.target.closest(".xterm")) return;
        event.preventDefault();
        event.stopPropagation();
        const next = cycleTerminal(stateRef.current, event.shiftKey ? -1 : 1);
        setRemoteId(undefined);
        setState(next);
        focusShell(next.activeId);
      }}
    >
      <div
        className="flex shrink-0 items-center gap-1 border-b border-border/70 px-1.5"
        // A click (pointer, or Enter/Space on a tab) activates through onActivate
        // between these two handlers; arrow-key navigation never sets the flag.
        onClickCapture={() => {
          pointerActivate.current = true;
        }}
        onClick={() => {
          pointerActivate.current = false;
        }}
      >
        <PanelTabStrip
          tabs={state.terminals.map((e, i) => ({
            id: e.id,
            label: e.name || (many ? `${title} ${i + 1}` : title),
            // A panel view and several terminal tabs can share the same title.
            closeLabel: e.panelAppId
              ? t("panels.terminal.closePanelTab", { number: i + 1, id: e.panelAppId }) +
                (e.name && e.name !== e.panelAppId ? " · " + e.name : "")
              : undefined,
            renameLabel: t("panels.terminal.rename"),
            icon: consoles.find((item) => item.appId === e.panelAppId)?.icon ?? SquareTerminal,
          }))}
          activeId={active}
          idPrefix={`terminal-sub-${tabId}`}
          hidden={false}
          label={title}
          closeLabel={t("panels.common.closeTab")}
          onActivate={(id) => {
            setRemoteId(undefined);
            setState((s) => ({ ...s, activeId: id }));
            if (pointerActivate.current) focusShell(id);
          }}
          onRename={(id, name) => setState((s) => renameTerminal(s, id, name))}
          onClose={(id) => void close(id)}
        />
        {remoteEntries.length > 0 && (
          <select
            id={`remote-terminal-select-${tabId}`}
            value={selectedRemote?.id ?? ""}
            className="max-w-52 rounded border border-border bg-background px-1.5 py-1 text-xs"
            aria-label={t("panels.terminal.remoteTerminals")}
            onChange={(event) => setRemoteId(event.target.value || undefined)}
          >
            <option value="">{t("panels.terminal.remoteTerminals")}</option>
            {remoteEntries.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {t(entry.live ? "panels.terminal.remoteRunning" : "panels.terminal.remoteHistory")}{" "}
                · {new Date(entry.startedAt).toLocaleString()} · {entry.id.slice(-6)}
              </option>
            ))}
          </select>
        )}
        {panelProject && (
          <PanelTerminalMenu
            project={panelProject}
            choices={consoles}
            tabs={state.terminals}
            connections={connections}
            activeId={active}
            launch={launch}
            onSwitch={(id) => {
              setLaunch("idle");
              setRemoteId(undefined);
              setState((s) => ({ ...s, activeId: id }));
              focusShell(id);
            }}
            onCreate={(choice) => void openPanel(choice)}
          />
        )}
        <button
          type="button"
          aria-label={t("panels.terminal.newTab")}
          title={t("panels.terminal.newTab")}
          onClick={add}
          disabled={launch === "checking" || state.terminals.length >= MAX_TERMINALS}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          <Plus size={14} />
        </button>
      </div>
      {startup.skipped.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
          <span
            role="status"
            className="max-h-24 min-w-0 flex-1 overflow-y-auto break-words [overflow-wrap:anywhere]"
          >
            {t("panels.terminal.skippedLaunches", { apps: startup.skipped.join(", ") })}
          </span>
          <button
            type="button"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent"
            aria-label={t("panels.terminal.dismissSkipped")}
            onClick={startup.dismissSkipped}
          >
            <X aria-hidden="true" size={14} />
          </button>
        </div>
      )}
      {launch !== "idle" && (
        <div
          role={launch === "failed" ? "alert" : "status"}
          className={
            "border-b px-3 py-2 text-xs " +
            (launch === "failed" ? "text-destructive" : "text-muted-foreground")
          }
        >
          {t(
            launch === "failed"
              ? "panels.terminal.panelUnavailable"
              : "panels.terminal.panelOpening",
          )}
        </div>
      )}
      {state.terminals.map((e) =>
        startup.opening.has(e.id) ? (
          e.id === state.activeId &&
          !selectedRemote && (
            <div key={e.id} role="status" className="p-3 text-xs text-muted-foreground">
              {t("panels.terminal.panelOpening")}
            </div>
          )
        ) : (
          <TerminalView
            key={e.id}
            cwd={e.panelAppId ? (panelProject ?? null) : cwd}
            panelAppId={e.panelAppId}
            disconnected={connections.get(e.id) === "disconnected"}
            onConnection={e.panelAppId ? (value) => reportConnection(e.id, value) : undefined}
            choice={consoles.find((item) => item.appId === e.panelAppId)}
            reopen={launch === "checking" ? undefined : (choice) => openPanel(choice, e.id)}
            ptyBase={terminalPtyBase(bucket, e.id)}
            historyKey={terminalHistoryKey(bucket, e.id)}
            engineSessionId={engineSessionId}
            active={!selectedRemote && e.id === state.activeId}
            focusRequest={focusTarget?.id === e.id ? focusTarget.n : 0}
            domId={`terminal-sub-${tabId}-body-${e.id}`}
            labelledBy={`terminal-sub-${tabId}-tab-${e.id}`}
          />
        ),
      )}
      {selectedRemote && (
        <TerminalView
          key={selectedRemote.id + (selectedRemote.live ? ":live" : ":history")}
          remoteId={selectedRemote.id}
          cwd={cwd}
          active
          focusRequest={0}
          domId={`remote-terminal-view-${tabId}`}
          labelledBy={`remote-terminal-select-${tabId}`}
        />
      )}
    </div>
  );
}

interface ViewProps {
  panelAppId?: string;
  disconnected?: boolean;
  onConnection?: (value?: PanelConsoleConnection) => void;
  choice?: ConsoleMenuChoice;
  reopen?: (choice: ConsoleMenuChoice) => Promise<boolean>;
  remoteId?: string;
  /** Working directory for the shell. */
  cwd: string | null;
  /** Pty base without the window suffix: `term:<bucket>:<terminalId>`. */
  ptyBase?: string;
  /** Where the Host saves this shell's text across restarts. */
  historyKey?: string;
  engineSessionId?: string | null;
  active: boolean;
  /** Bumped when this shell should take keyboard focus; 0 = never asked. */
  focusRequest: number;
  /** Matches the sub-tab strip's aria-controls / tab button id. */
  domId: string;
  labelledBy: string;
}

/**
 * Interactive shell, modeled on Codex: xterm.js in the renderer driven by a
 * node-pty in main over IPC. term.onData → pty:write; pty:data → term.write;
 * a ResizeObserver keeps the pty's cols/rows in sync via FitAddon.
 */
function TerminalView({
  choice,
  reopen,
  panelAppId,
  disconnected,
  onConnection,
  remoteId,
  cwd,
  ptyBase,
  historyKey,
  engineSessionId,
  active,
  focusRequest,
  domId,
  labelledBy,
}: ViewProps) {
  const { t } = useT();
  // Capture in a ref so the xterm-building effect (keyed on sessionId only) can
  // read the latest translator without re-running on a language switch (which
  // would tear down xterm and lose scrollback).
  const tRef = useRef(t);
  tRef.current = t;
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Window-unique session id: two windows on the same repo must not share (and
  // thereby hijack) one pty. windowToken is this renderer process's pid.
  const localId = ptyBase ? `${ptyBase}@${window.codeshell.windowToken}` : "";
  // Capture cwd once for the initial spawn; later cwd changes must NOT rebuild
  // the terminal (that would destroy xterm while the pty keeps running, losing
  // all scrollback). The session id already changes when the repo changes.
  const spawnCwdRef = useRef(cwd);
  const panelAppIdRef = useRef(panelAppId);
  const spawnSessionRef = useRef(engineSessionId);
  const historyKeyRef = useRef(historyKey);
  const spawnCwd = spawnCwdRef.current;
  const panelDirectory = panelAppId && spawnCwd ? panelDirectoryLabel(spawnCwd) : undefined;
  const termRef = useRef<Terminal | null>(null);
  const exits = useRef(0);
  const restart = async () => {
    const term = termRef.current;
    if (!term || !choice || !reopen || !disconnected || cwd !== spawnCwd) return;
    const before = exits.current;
    if (!(await reopen(choice)) || term !== termRef.current || before !== exits.current) return;
    // Keep the visible scrollback and subscriptions. The new process owns
    // the same PTY id and may have already sent its first prompt.
    term.options.disableStdin = false;
    term.options.cursorBlink = true;
    onConnection?.("running");
    void window.codeshell.ptyResize(localId, term.cols, term.rows).catch(() => undefined);
    if (hostRef.current?.clientWidth) term.focus();
  };
  const [hasSelection, setHasSelection] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "copyFailed" | null>(null);
  const copySelection = async () => {
    const term = termRef.current;
    const text = term?.getSelection();
    if (!text) return;
    const copied = await copyText(text);
    if (termRef.current === term) setCopyStatus(copied ? "copied" : "copyFailed");
  };
  useEffect(() => {
    if (!copyStatus) return;
    const timer = setTimeout(() => setCopyStatus(null), 2000);
    return () => clearTimeout(timer);
  }, [copyStatus]);
  const [remoteViewers, setRemoteViewers] = useState(0);
  useEffect(
    () =>
      window.codeshell.onPtyRemoteViewers?.((msg) => {
        if (!remoteId && msg.sessionId === localId) setRemoteViewers(msg.count);
      }),
    [localId, remoteId],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const sessionId = remoteId ? "term:shared:" + crypto.randomUUID() : localId;

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: "bar",
      fontSize: 13,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, "Cascadia Code", "Roboto Mono", monospace',
      theme: readTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    termRef.current = term;
    const selection = term.onSelectionChange(() => {
      setHasSelection(term.hasSelection());
      setCopyStatus(null);
    });
    term.attachCustomKeyEventHandler((event) => {
      // Let the workbench handle the palette shortcut in panel consoles.
      // Otherwise xterm consumes Ctrl+K and readline deletes the rest of the input.
      if (
        panelAppIdRef.current &&
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      )
        return false;
      if (
        !event.altKey &&
        !event.metaKey &&
        event.ctrlKey &&
        event.shiftKey &&
        event.key.toLowerCase() === "c"
      ) {
        event.preventDefault();
        if (event.type === "keydown" && !event.repeat) void copySelection();
        return false;
      }
      return true;
    });
    // xterm's native copy handler writes its buffer selection before this event bubbles.
    const onCopy = (event: ClipboardEvent) => {
      if (event.defaultPrevented && event.clipboardData && term.hasSelection())
        setCopyStatus("copied");
    };
    host.addEventListener("copy", onCopy);
    const themeObserver = new MutationObserver(() => {
      term.options.theme = readTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    // Make file paths and URLs in shell output clickable. xterm asks us, per
    // buffer row, which ranges are links; findTerminalLinks does the matching
    // (unit-tested in terminalLinks.test.ts). Paths open in the editor relative
    // to the shell's cwd; URLs open in the OS browser.
    const offLinks = registerTerminalLinks(term, () => spawnCwdRef.current ?? undefined);

    // xterm answers terminal queries (colors, device attributes) through onData
    // while it parses output. Answers to replayed scrollback are stale and must
    // not reach the shell; live answers are tagged so that, with a phone also
    // attached, only the active client's answer is delivered.
    let parsing = 0;
    let replaying = 0;
    const offInput = term.onData((data) => {
      if (replaying > 0 || term.options.disableStdin) return;
      void window.codeshell.ptyWrite(sessionId, data, parsing > 0);
    });

    // Shell → renderer (filter to our session — channels are shared).
    const offData = window.codeshell.onPtyData((msg) => {
      if (msg.sessionId !== sessionId) return;
      parsing++;
      if (msg.replay) replaying++;
      term.write(msg.data, () => {
        parsing--;
        if (msg.replay) replaying--;
      });
    });
    const disconnectPanel = () => {
      exits.current++;
      term.options.disableStdin = true;
      term.options.cursorBlink = false;
      onConnection?.("disconnected");
    };
    const offExit = window.codeshell.onPtyExit((msg) => {
      if (msg.sessionId === sessionId) {
        if (panelAppIdRef.current) disconnectPanel();
        term.write(
          `\r\n\x1b[2m${tRef.current("panels.terminal.processExited", { code: msg.exitCode })}\x1b[0m\r\n`,
        );
      }
    });

    // Start the pty, then push the real viewport size once we know it.
    const beforeAttach = exits.current;
    const opened = remoteId
      ? window.codeshell.ptyRemoteAttach({
          sessionId,
          remoteId,
          cwd: spawnCwdRef.current ?? undefined,
          cols: term.cols,
          rows: term.rows,
        })
      : window.codeshell.ptyStart({
          sessionId,
          cwd: spawnCwdRef.current ?? undefined,
          ...(panelAppIdRef.current
            ? { panelConsole: { appId: panelAppIdRef.current } }
            : {
                historyKey: historyKeyRef.current,
                ...(spawnSessionRef.current ? { engineSessionId: spawnSessionRef.current } : {}),
              }),
          cols: term.cols,
          rows: term.rows,
        });
    void opened
      .then((result) => {
        if (disposed) {
          if (remoteId) void window.codeshell.ptyRemoteDetach(sessionId).catch(() => undefined);
          return;
        }
        if (!result.ok) {
          if (panelAppIdRef.current) {
            disconnectPanel();
            term.write(tRef.current("panels.terminal.panelDisconnected") + "\r\n");
            return;
          }
          term.write(
            `\r\n\x1b[31m${tRef.current("panels.terminal.startFailed", { detail: result.detail })}\x1b[0m\r\n`,
          );
          return;
        }
        if ("live" in result && !result.live) {
          if (panelAppIdRef.current) return disconnectPanel();
          term.options.disableStdin = true;
          term.options.cursorBlink = false;
          return;
        }
        if (beforeAttach === exits.current) onConnection?.("running");
        void window.codeshell.ptyResize(sessionId, term.cols, term.rows).catch(() => undefined);
      })
      .catch((e) => {
        if (!disposed) {
          if (panelAppIdRef.current) {
            disconnectPanel();
            term.write(tRef.current("panels.terminal.panelDisconnected") + "\r\n");
            return;
          }
          const detail = e instanceof Error ? e.message : String(e);
          term.write(
            `\r\n\x1b[31m${tRef.current("panels.terminal.startFailed", { detail })}\x1b[0m\r\n`,
          );
        }
      });

    const ro = new ResizeObserver(() => {
      // A hidden sub-terminal has no size; fitting it would shrink the pty to one column.
      if (host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        fit.fit();
        // Resize is best-effort: the process may exit between the observer
        // callback and main's lookup, or the window may be closing. Never turn
        // that normal lifecycle race into an unhandled renderer page error.
        void window.codeshell.ptyResize(sessionId, term.cols, term.rows).catch(() => undefined);
      } catch {
        /* host detached mid-resize */
      }
    });
    ro.observe(host);

    return () => {
      disposed = true;
      onConnection?.();
      ro.disconnect();
      themeObserver.disconnect();
      selection.dispose();
      host.removeEventListener("copy", onCopy);
      termRef.current = null;
      offInput.dispose();
      offData();
      offExit();
      offLinks.dispose();
      term.dispose();
      if (remoteId) void window.codeshell.ptyRemoteDetach(sessionId).catch(() => undefined);
      // Note: we intentionally do NOT ptyKill here — the shell persists across
      // panel toggles for the life of the session (killed on app quit/window
      // close). cwd is intentionally excluded from deps (see cwdRef above).
    };
  }, [localId, remoteId]);

  // Declared after the xterm effect so termRef is set on the first run.
  useEffect(() => {
    if (focusRequest > 0) termRef.current?.focus();
  }, [focusRequest]);

  return (
    <div
      id={domId}
      role="tabpanel"
      aria-labelledby={labelledBy}
      hidden={!active}
      className={active ? "flex min-h-0 flex-1 flex-col bg-background" : "hidden"}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        {panelAppId ? (
          <div
            data-console-identity=""
            className="flex min-w-0 flex-1 select-text flex-wrap items-baseline gap-x-2 font-mono text-xs"
          >
            <bdi className="max-w-full truncate" title={panelAppId}>
              {panelAppId}
            </bdi>
            {panelDirectory && (
              <span
                className="min-w-0 truncate whitespace-pre text-left text-muted-foreground"
                title={panelDirectory}
                dir="rtl"
              >
                <bdi dir="ltr">{panelDirectory}</bdi>
              </span>
            )}
          </div>
        ) : (
          <span
            className="min-w-0 truncate font-mono text-xs text-muted-foreground"
            title={spawnCwd ?? "~"}
          >
            {spawnCwd ?? "~"}
          </span>
        )}
        {remoteViewers > 0 && (
          <span className="shrink-0 rounded bg-status-warn/15 px-1.5 py-0.5 text-xs text-status-warn">
            {t("panels.terminal.remoteViewers", { count: remoteViewers })}
          </span>
        )}
        <span role="status" className="ml-auto shrink-0 text-xs text-muted-foreground">
          {copyStatus && t(`panels.terminal.${copyStatus}`)}
        </span>
        {disconnected && choice && spawnCwd && cwd === spawnCwd && (
          <button
            type="button"
            disabled={!reopen}
            title={t("panels.terminal.panelRestartHint", {
              app: choice.appId,
              version: choice.version,
            })}
            className="inline-flex h-7 min-w-0 max-w-[65%] shrink-0 items-center gap-1 rounded-md bg-accent px-2 text-xs font-medium text-accent-foreground hover:bg-accent/75 disabled:opacity-50"
            onClick={() => void restart()}
          >
            <RotateCw aria-hidden="true" size={12} className="shrink-0" />
            <span className="truncate">
              {t("panels.terminal.panelRestart", { version: choice.version })}
            </span>
          </button>
        )}
        <button
          type="button"
          disabled={!hasSelection}
          aria-label={t("panels.terminal.copySelection")}
          title={t("panels.terminal.copySelection")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void copySelection()}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-ring disabled:opacity-40"
        >
          {copyStatus === "copied" ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      {cwd !== spawnCwd && (
        <div className="shrink-0 border-b border-status-warn/30 bg-status-warn/10 px-3 py-1.5 text-xs text-status-warn">
          {t("panels.terminal.workspaceChanged")}
        </div>
      )}
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden p-2" />
    </div>
  );
}

/**
 * Register an xterm link provider that underlines file paths and URLs in the
 * shell output and routes clicks. Returns a disposable.
 *
 * xterm calls provideLinks(y, cb) with a 1-based row in the *active* buffer; we
 * read that row's text, run the (DOM-free, tested) matcher, and translate each
 * match's 0-based char offset into xterm's 1-based {x,y} range. A link spanning
 * wrapped rows is intentionally not stitched — the matcher sees one row at a
 * time, which keeps the common single-row case correct and cheap.
 */
function registerTerminalLinks(
  term: Terminal,
  getCwd: () => string | undefined,
): { dispose: () => void } {
  const provider: ILinkProvider = {
    provideLinks(y, callback) {
      const line: IBufferLine | undefined = term.buffer.active.getLine(y - 1);
      if (!line) {
        callback(undefined);
        return;
      }
      const text = line.translateToString(true);
      const matches = findTerminalLinks(text);
      if (matches.length === 0) {
        callback(undefined);
        return;
      }
      const links: ILink[] = matches.map((mt) => ({
        // xterm ranges are 1-based and inclusive of the end cell.
        range: {
          start: { x: mt.start + 1, y },
          end: { x: mt.start + mt.length, y },
        },
        text: mt.text,
        activate: () => {
          if (mt.kind === "url") {
            void window.codeshell.openExternal(mt.text);
          } else {
            void openDocument({ ...splitPathAndLine(mt.text), cwd: getCwd() });
          }
        },
      }));
      callback(links);
    },
  };
  return term.registerLinkProvider(provider);
}

/** Map the app's light/dark theme onto xterm colors. */
function readTheme(): ITheme {
  const dark =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  return dark
    ? {
        background: "#09090b",
        foreground: "#e4e4e7",
        cursor: "#e4e4e7",
        selectionBackground: "#548eda99",
        selectionInactiveBackground: "#548eda66",
      }
    : {
        background: "#ffffff",
        foreground: "#18181b",
        cursor: "#18181b",
        selectionBackground: "#498ced66",
        selectionInactiveBackground: "#498ced44",
      };
}
