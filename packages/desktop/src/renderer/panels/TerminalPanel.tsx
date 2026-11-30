import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, TerminalSquare } from "lucide-react";
import { copyText } from "../lib/clipboard";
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

interface Props {
  /** Working directory for the shell. */
  cwd: string | null;
  /** Stable id so the pty survives panel re-mounts within a session. */
  sessionId: string;
  /** The conversation's Session, which authorizes a managed-worktree cwd. */
  engineSessionId?: string | null;
}

/**
 * Interactive shell, modeled on Codex: xterm.js in the renderer driven by a
 * node-pty in main over IPC. term.onData → pty:write; pty:data → term.write;
 * a ResizeObserver keeps the pty's cols/rows in sync via FitAddon.
 */
export function TerminalPanel({ cwd, sessionId: baseId, engineSessionId }: Props) {
  const { t } = useT();
  // Capture in a ref so the xterm-building effect (keyed on sessionId only) can
  // read the latest translator without re-running on a language switch (which
  // would tear down xterm and lose scrollback).
  const tRef = useRef(t);
  tRef.current = t;
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Window-unique session id: two windows on the same repo must not share (and
  // thereby hijack) one pty. windowToken is this renderer process's pid.
  const sessionId = `${baseId}@${window.codeshell.windowToken}`;
  // Capture cwd once for the initial spawn; later cwd changes must NOT rebuild
  // the terminal (that would destroy xterm while the pty keeps running, losing
  // all scrollback). The session id already changes when the repo changes.
  const spawnCwdRef = useRef(cwd);
  const spawnSessionRef = useRef(engineSessionId);
  const spawnCwd = spawnCwdRef.current;
  const termRef = useRef<Terminal | null>(null);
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
        if (msg.sessionId === sessionId) setRemoteViewers(msg.count);
      }),
    [sessionId],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;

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
      if (replaying > 0) return;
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
    const offExit = window.codeshell.onPtyExit((msg) => {
      if (msg.sessionId === sessionId) {
        term.write(
          `\r\n\x1b[2m${tRef.current("panels.terminal.processExited", { code: msg.exitCode })}\x1b[0m\r\n`,
        );
      }
    });

    // Start the pty, then push the real viewport size once we know it.
    void window.codeshell
      .ptyStart({
        sessionId,
        cwd: spawnCwdRef.current ?? undefined,
        ...(spawnSessionRef.current ? { engineSessionId: spawnSessionRef.current } : {}),
        cols: term.cols,
        rows: term.rows,
      })
      .then((result) => {
        if (disposed) return;
        if (!result.ok) {
          term.write(
            `\r\n\x1b[31m${tRef.current("panels.terminal.startFailed", { detail: result.detail })}\x1b[0m\r\n`,
          );
          return;
        }
        void window.codeshell.ptyResize(sessionId, term.cols, term.rows).catch(() => undefined);
      })
      .catch((e) => {
        if (!disposed) {
          const detail = e instanceof Error ? e.message : String(e);
          term.write(
            `\r\n\x1b[31m${tRef.current("panels.terminal.startFailed", { detail })}\x1b[0m\r\n`,
          );
        }
      });

    const ro = new ResizeObserver(() => {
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

    term.focus();

    return () => {
      disposed = true;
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
      // Note: we intentionally do NOT ptyKill here — the shell persists across
      // panel toggles for the life of the session (killed on app quit/window
      // close). cwd is intentionally excluded from deps (see cwdRef above).
    };
  }, [sessionId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <TerminalSquare size={15} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        <span className="text-xs font-medium text-foreground">{t("panels.terminal.title")}</span>
        <span
          className="min-w-0 truncate font-mono text-xs text-muted-foreground"
          title={spawnCwd ?? "~"}
        >
          {spawnCwd ?? "~"}
        </span>
        {remoteViewers > 0 && (
          <span className="shrink-0 rounded bg-status-warn/15 px-1.5 py-0.5 text-xs text-status-warn">
            {t("panels.terminal.remoteViewers", { count: remoteViewers })}
          </span>
        )}
        <span role="status" className="ml-auto shrink-0 text-xs text-muted-foreground">
          {copyStatus && t(`panels.terminal.${copyStatus}`)}
        </span>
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
            const { path } = splitPathAndLine(mt.text);
            void window.codeshell.openPath(path, getCwd());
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
