import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { MobileProjectMeta, MobileTerminalInfo } from "@cjhyy/code-shell-core";
import {
  ctrlSequence,
  type RemoteTerminalChannel,
  type TerminalServerEvent,
} from "../src/hooks/remoteTerminalChannel.js";
import "./remote-terminal.css";
import { projectForCwd } from "../src/lib/format.js";
import { interpolate, type WebTranslateParams } from "../src/i18n/translate.js";
import type { UILanguage } from "../src/lib/uiLanguage.js";
import { useWebsiteLanguage } from "./website-language.js";

export interface TerminalControls {
  enabled?: boolean;
  terminals: MobileTerminalInfo[];
  selected?: string;
  opening: boolean;
  ended: boolean;
  message: string;
}

/** Imperative entry points for an embedding shell such as the phone app. */
export interface RemoteTerminalHandle {
  /** Attach to an existing terminal. Never starts one. */
  open: (terminalId: string) => void;
  /** Start a new terminal. Call it only for an explicit user request. */
  create: () => void;
}

interface Props {
  fontFamily?: string;
  onControlsChange?: (value: TerminalControls) => void;
  openHandle?: React.Ref<RemoteTerminalHandle>;
  channel: RemoteTerminalChannel;
  /** New terminals start in this project's root (Desktop home when absent). */
  projectId?: string;
  scope?: MobileProjectMeta;
  /**
   * Raise the keyboard whenever a terminal attaches. Defaults to on for the standalone page and
   * off when embedded (`onControlsChange`), where attaching is for reading until the user taps.
   */
  autoFocus?: boolean;
  /** Embedded views pass their own language; the standalone page follows the website's. */
  language?: UILanguage;
}

const TEXT = {
  region: ["终端", "Terminal"],
  choose: ["选择终端", "Choose terminal"],
  endedOption: ["已结束的终端", "Ended terminal"],
  none: ["没有正在运行的终端", "No running terminals"],
  create: ["新建终端", "New terminal"],
  kill: ["结束", "End"],
  confirmKill: [
    "结束这个终端？桌面上的同一个终端也会一起关闭。",
    "End this terminal? It also closes on your computer.",
  ],
  disabled: [
    "桌面端还没有开启远程终端。在电脑上打开 设置 → 手机遥控 → 允许远程终端 后再试。",
    "Remote terminals are off. On your computer, turn on Settings → Mobile remote → Allow remote terminal.",
  ],
  offline: ["连接已断开，请重连后再试。", "Disconnected. Reconnect and try again."],
  exited: ["[进程已退出 (code {code})]", "[Process exited (code {code})]"],
  keys: ["快捷键", "Shortcut keys"],
  keyboard: ["键盘", "Keyboard"],
  latest: ["回到最新输出", "Jump to latest output"],
  latestShort: ["最新", "Latest"],
  connecting: ["连接中…", "Connecting…"],
  running: ["运行中", "Running"],
  ended: ["已结束", "Ended"],
  detached: ["未连接", "Not attached"],
  remote: ["远程开的", "remote"],
  desktop: ["桌面", "desktop"],
} as const;
type TextKey = keyof typeof TEXT;
function text(language: UILanguage, key: TextKey, params?: WebTranslateParams): string {
  return interpolate(TEXT[key][language === "en" ? 1 : 0], params);
}

/** Keys a phone keyboard lacks but terminal programs like Claude Code need. */
const KEYS: Array<{
  id: string;
  label: string;
  data: string | ((appCursor: boolean) => string);
}> = [
  { id: "esc", label: "Esc", data: "\x1b" },
  { id: "tab", label: "Tab", data: "\t" },
  { id: "shift-tab", label: "⇧Tab", data: "\x1b[Z" },
  { id: "up", label: "↑", data: (app) => (app ? "\x1bOA" : "\x1b[A") },
  { id: "down", label: "↓", data: (app) => (app ? "\x1bOB" : "\x1b[B") },
  { id: "left", label: "←", data: (app) => (app ? "\x1bOD" : "\x1b[D") },
  { id: "right", label: "→", data: (app) => (app ? "\x1bOC" : "\x1b[C") },
  { id: "ctrl-c", label: "^C", data: "\x03" },
];

function newRequestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function darkTheme(): boolean {
  const explicit = document.documentElement.dataset.theme;
  if (explicit) return explicit === "dark";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

export function terminalLabel(info: MobileTerminalInfo, language: UILanguage = "zh"): string {
  return `${info.title} · ${text(language, info.origin === "remote" ? "remote" : "desktop")} · ${info.pid}`;
}

/** Keep the pointer from moving focus: a tap on a key must not raise or drop the keyboard. */
const keepFocus = (event: React.PointerEvent) => event.preventDefault();

function KeyboardIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
      <rect x="2.5" y="6" width="19" height="12" rx="2" fill="none" stroke="currentColor" />
      <path
        d="M6 9.5h1M9 9.5h1M12 9.5h1M15 9.5h1M18 9.5h0.5M6 12h1M9 12h1M12 12h1M15 12h1M18 12h0.5M8 15h8"
        stroke="currentColor"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * The SAME shell a Desktop terminal tab shows: output is mirrored to every
 * viewer, and whoever typed last decides the terminal size.
 */
export function RemoteTerminal({
  channel,
  projectId,
  scope,
  openHandle,
  onControlsChange,
  fontFamily,
  autoFocus,
  language: languageProp,
}: Props) {
  const websiteLanguage = useWebsiteLanguage();
  const language = languageProp ?? websiteLanguage;
  const t = (key: TextKey, params?: WebTranslateParams) => text(language, key, params);
  const languageRef = useRef(language);
  languageRef.current = language;
  const focusOnAttach = useRef(false);
  focusOnAttach.current = autoFocus ?? !onControlsChange;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const selectedRef = useRef<string | undefined>(undefined);
  const pendingRef = useRef<string | undefined>(undefined);
  const enabledRef = useRef<boolean | undefined>(undefined);
  const endedRef = useRef(false);
  const ctrlRef = useRef(false);
  /** A reader's viewport line to restore when the same terminal is replayed after a reconnect. */
  const restoreLineRef = useRef<number | undefined>(undefined);
  const readingRef = useRef(false);
  /**
   * Ends the current touch drag and its fling, with every leftover (pixel remainder, velocity,
   * queued frame). Leaving the current view — jump to latest, switch, create, replay, exit,
   * disable — must not let an old gesture keep scrolling the view that replaces it.
   */
  const stopTouchScrollRef = useRef<() => void>(() => {});
  const [enabled, setEnabled] = useState<boolean>();
  const [terminals, setTerminals] = useState<MobileTerminalInfo[]>([]);
  const [selected, setSelected] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [ended, setEnded] = useState(false);
  const [ctrl, setCtrl] = useState(false);
  const [typing, setTyping] = useState(false);
  const [reading, setReading] = useState(false);
  const [message, setMessage] = useState("");

  const setEnabledState = (value: boolean) => {
    enabledRef.current = value;
    setEnabled(value);
  };
  const setEndedState = (value: boolean) => {
    endedRef.current = value;
    setEnded(value);
  };

  /** Drop every one-shot input state. Leaving a terminal also lowers the keyboard. */
  const resetInput = useCallback((lowerKeyboard: boolean) => {
    ctrlRef.current = false;
    setCtrl(false);
    if (lowerKeyboard) termRef.current?.blur();
  }, []);

  /** Input reaches only an attached, live terminal over a connected, allowed channel. */
  const canType = useCallback(
    () =>
      !!selectedRef.current &&
      !pendingRef.current &&
      !endedRef.current &&
      enabledRef.current !== false &&
      channel.online,
    [channel],
  );

  const request = useCallback(
    (terminalId: string | undefined) => {
      const term = termRef.current;
      if (!term || pendingRef.current) return;
      stopTouchScrollRef.current();
      const previous = selectedRef.current;
      if (previous !== terminalId) {
        resetInput(true);
        restoreLineRef.current = undefined;
        if (previous) {
          channel.send({ type: "terminal.detach", terminalId: previous });
          selectedRef.current = undefined;
          setSelected(undefined);
        }
      }
      const requestId = newRequestId();
      pendingRef.current = requestId;
      setMessage("");
      setOpening(true);
      if (
        !channel.send({
          type: "terminal.open",
          requestId,
          ...(terminalId ? { terminalId } : projectId ? { projectId } : {}),
          cols: term.cols,
          rows: term.rows,
        })
      ) {
        pendingRef.current = undefined;
        setOpening(false);
        setMessage(text(languageRef.current, "offline"));
      }
    },
    [channel, projectId, resetInput],
  );
  const open = useCallback(
    (terminalId: string) => {
      if (typeof terminalId === "string" && terminalId) request(terminalId);
    },
    [request],
  );
  const create = useCallback(() => request(undefined), [request]);
  React.useImperativeHandle(openHandle, () => ({ open, create }), [open, create]);
  const notify = useRef(onControlsChange);
  notify.current = onControlsChange;
  useEffect(() => {
    notify.current?.({ enabled, terminals, selected, opening, ended, message });
  }, [enabled, terminals, selected, opening, ended, message]);
  // Expo reserializes props across its DOM bridge. Only rebuild xterm when the scope actually changes.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const scopeKey = JSON.stringify([scope?.id, scope?.path, scope?.roots?.map((r) => r.path)]);
  const openRef = useRef(open);
  openRef.current = open;
  const requestRef = useRef(request);
  requestRef.current = request;

  const send = useCallback(
    (data: string) => {
      const terminalId = selectedRef.current;
      if (terminalId && canType()) channel.send({ type: "terminal.input", terminalId, data });
    },
    [channel, canType],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const dark = darkTheme();
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontSize: window.matchMedia?.("(max-width: 720px)").matches ? 12 : 13,
      fontFamily:
        fontFamily ??
        'ui-monospace, SFMono-Regular, Menlo, Monaco, "Cascadia Code", "Roboto Mono", monospace',
      theme: dark
        ? { background: "#09090b", foreground: "#e4e4e7", cursor: "#e4e4e7" }
        : { background: "#ffffff", foreground: "#18181b", cursor: "#18181b" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    termRef.current = term;

    // Following the newest output vs. reading history: xterm keeps a reader's viewport while
    // output arrives; this only tracks which one it is for the "jump to latest" button.
    const updateReading = () => {
      const buffer = term.buffer.active;
      const next = buffer.viewportY < buffer.baseY;
      if (next === readingRef.current) return;
      readingRef.current = next;
      setReading(next);
    };
    const offScroll = term.onScroll(updateReading);
    const offParsed = term.onWriteParsed(updateReading);
    // xterm 6 has no touch scrolling. A one-finger drag scrolls history like a native list,
    // with a short fling; a drag is not a tap, so it never raises the keyboard.
    let touchY: number | undefined;
    let carry = 0;
    let velocity = 0;
    let lastTouch = 0;
    let fling = 0;
    const lineHeight = () => {
      const rows = term.element?.querySelector(".xterm-rows");
      return Math.max(1, (rows?.clientHeight || host.clientHeight) / Math.max(1, term.rows));
    };
    const scrollByPixels = (pixels: number) => {
      carry += pixels;
      const lines = Math.trunc(carry / lineHeight());
      if (!lines) return;
      carry -= lines * lineHeight();
      term.scrollLines(lines);
    };
    // A stopped drag stays stopped until the next touchstart: its remaining moves and its
    // touchend are ignored, so it cannot scroll or fling the view that replaced it.
    const stopTouchScroll = () => {
      cancelAnimationFrame(fling);
      fling = 0;
      touchY = undefined;
      carry = 0;
      velocity = 0;
    };
    stopTouchScrollRef.current = stopTouchScroll;
    const onTouchStart = (event: TouchEvent) => {
      stopTouchScroll();
      touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
      lastTouch = event.timeStamp;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (touchY === undefined || event.touches.length !== 1) return;
      const y = event.touches[0].clientY;
      const delta = touchY - y;
      touchY = y;
      velocity = delta / Math.max(1, event.timeStamp - lastTouch);
      lastTouch = event.timeStamp;
      scrollByPixels(delta);
      event.preventDefault();
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (touchY === undefined) return;
      touchY = undefined;
      let step = event.type === "touchend" ? velocity * 16 : 0;
      const glide = () => {
        if (Math.abs(step) < 0.5) {
          fling = 0;
          return;
        }
        scrollByPixels(step);
        step *= 0.92;
        fling = requestAnimationFrame(glide);
      };
      if (Math.abs(step) > 2) fling = requestAnimationFrame(glide);
    };
    host.addEventListener("touchstart", onTouchStart, { passive: true });
    host.addEventListener("touchmove", onTouchMove, { passive: false });
    host.addEventListener("touchend", onTouchEnd);
    host.addEventListener("touchcancel", onTouchEnd);
    const textarea = term.textarea;
    const onFocus = () => setTyping(true);
    const onBlur = () => setTyping(false);
    textarea?.addEventListener("focus", onFocus);
    textarea?.addEventListener("blur", onBlur);

    // xterm answers terminal queries through onData while parsing output; see
    // TerminalPanel on Desktop. Replayed queries are stale; live answers are
    // tagged so only the most recently active client's answer reaches the shell.
    let parsing = 0;
    let replaying = 0;
    const write = (data: string, replay = false, done?: () => void) => {
      parsing++;
      if (replay) replaying++;
      term.write(data, () => {
        parsing--;
        if (replay) replaying--;
        done?.();
      });
    };
    const offInput = term.onData((data) => {
      const terminalId = selectedRef.current;
      if (replaying > 0 || !terminalId || !canType()) return;
      if (parsing > 0) {
        channel.send({ type: "terminal.input", terminalId, data, reply: true });
        return;
      }
      if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrl(false);
        data = ctrlSequence(data);
      }
      send(data);
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        return;
      }
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const terminalId = selectedRef.current;
        if (terminalId) {
          channel.send({ type: "terminal.resize", terminalId, cols: term.cols, rows: term.rows });
        }
      }, 80);
    });
    observer.observe(host);

    const revoke = () => {
      stopTouchScroll();
      pendingRef.current = undefined;
      selectedRef.current = undefined;
      restoreLineRef.current = undefined;
      setEnabledState(false);
      setOpening(false);
      setSelected(undefined);
      setEndedState(false);
      setTerminals([]);
      setMessage("");
      resetInput(true);
      // xterm parses asynchronously. Reset both the visible buffer and any
      // output already queued before revocation, ahead of the next replay.
      term.reset();
      if (parsing) write("\x1bc", true);
      updateReading();
    };
    const onEvent = (event: TerminalServerEvent) => {
      switch (event.type) {
        case "terminal.list.ok": {
          if (!event.enabled) return revoke();
          setEnabledState(true);
          const scope = scopeRef.current;
          const visible = scope
            ? event.terminals.filter((item) => projectForCwd(item.cwd, [scope]))
            : event.terminals;
          setTerminals(visible);
          // Land on the newest running terminal so "open the page" ≈ "see my shell".
          // This only attaches an existing terminal; creating one needs an explicit request.
          if (!selectedRef.current && !pendingRef.current && visible.length) {
            openRef.current(visible[visible.length - 1].id);
          }
          return;
        }
        case "terminal.opened": {
          if (event.requestId !== pendingRef.current) return;
          stopTouchScroll();
          pendingRef.current = undefined;
          setOpening(false);
          const restore =
            selectedRef.current === event.terminal.id ? restoreLineRef.current : undefined;
          restoreLineRef.current = undefined;
          selectedRef.current = event.terminal.id;
          setSelected(event.terminal.id);
          setEndedState(false);
          term.reset();
          write(event.replay, true, () => {
            if (restore !== undefined)
              term.scrollToLine(Math.min(restore, term.buffer.active.baseY));
            updateReading();
          });
          if (focusOnAttach.current) term.focus();
          channel.send({ type: "terminal.list" });
          return;
        }
        case "terminal.data":
          if (event.terminalId === selectedRef.current) write(event.data);
          return;
        case "terminal.exit":
          if (event.terminalId !== selectedRef.current) return;
          stopTouchScroll();
          resetInput(true);
          setEndedState(true);
          write(
            `\r\n\x1b[2m${text(languageRef.current, "exited", { code: event.exitCode })}\x1b[0m\r\n`,
          );
          channel.send({ type: "terminal.list" });
          return;
        case "terminal.error":
          if (event.requestId) {
            // A reply to a request that is no longer current (old socket, superseded) is stale.
            if (event.requestId !== pendingRef.current) return;
            setOpening(false);
            pendingRef.current = undefined;
            // Reattach keeps the selected id for scroll restoration. A failed
            // reattach has no live viewer and must not accept more input.
            if (selectedRef.current) {
              resetInput(true);
              if (event.code === "not_found") setEndedState(true);
              else {
                selectedRef.current = undefined;
                setSelected(undefined);
              }
            }
          } else if (event.terminalId !== selectedRef.current) {
            return;
          }
          if (event.code === "disabled") return revoke();
          setMessage(event.message);
          return;
      }
    };
    const offEvents = channel.subscribe(onEvent);
    const resync = () => {
      setOpening(false);
      pendingRef.current = undefined;
      // Nothing typed or latched before the socket changed may reach the reattached shell.
      resetInput(false);
      channel.send({ type: "terminal.list" });
      // A new socket lost the attachment; reattaching replays the scrollback. An ended
      // terminal stays as it is: reattaching it could only fail or resurrect a stale view.
      const terminalId = selectedRef.current;
      if (terminalId && !endedRef.current) {
        // The reader's place is where the view is now, not where an old fling would carry it.
        stopTouchScroll();
        const buffer = term.buffer.active;
        const line = buffer.viewportY < buffer.baseY ? buffer.viewportY : undefined;
        requestRef.current(terminalId);
        if (pendingRef.current) restoreLineRef.current = line;
      }
    };
    const offReconnect = channel.onReconnect(resync);
    if (channel.online) channel.send({ type: "terminal.list" });

    return () => {
      offEvents();
      offReconnect();
      observer.disconnect();
      clearTimeout(resizeTimer);
      offInput.dispose();
      offScroll.dispose();
      offParsed.dispose();
      stopTouchScroll();
      stopTouchScrollRef.current = () => {};
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchmove", onTouchMove);
      host.removeEventListener("touchend", onTouchEnd);
      host.removeEventListener("touchcancel", onTouchEnd);
      textarea?.removeEventListener("focus", onFocus);
      textarea?.removeEventListener("blur", onBlur);
      if (selectedRef.current) {
        channel.send({ type: "terminal.detach", terminalId: selectedRef.current });
      }
      selectedRef.current = undefined;
      pendingRef.current = undefined;
      restoreLineRef.current = undefined;
      readingRef.current = false;
      ctrlRef.current = false;
      termRef.current = null;
      term.dispose();
    };
  }, [channel, send, canType, resetInput, scopeKey, fontFamily]);

  const pressKey = (key: (typeof KEYS)[number]) => {
    const term = termRef.current;
    if (!term || !canType()) return;
    const data =
      typeof key.data === "string" ? key.data : key.data(term.modes.applicationCursorKeysMode);
    send(data);
    // The standalone page keeps typing focus; a phone key bar must not pop the keyboard.
    if (focusOnAttach.current) term.focus();
  };

  const toggleCtrl = () => {
    if (!canType()) return;
    ctrlRef.current = !ctrlRef.current;
    setCtrl(ctrlRef.current);
    // Ctrl is always followed by a typed letter, so it asks for the keyboard explicitly.
    termRef.current?.focus();
  };

  const toggleKeyboard = () => {
    const term = termRef.current;
    if (!term) return;
    if (term.textarea && document.activeElement === term.textarea) term.blur();
    else if (canType()) term.focus();
  };

  const jumpToLatest = () => {
    stopTouchScrollRef.current();
    termRef.current?.scrollToBottom();
  };

  const kill = () => {
    const terminalId = selectedRef.current;
    if (!terminalId || !window.confirm(t("confirmKill"))) return;
    channel.send({ type: "terminal.kill", terminalId });
  };

  const live = !!selected && !opening && !ended && enabled !== false;
  const status = opening
    ? t("connecting")
    : ended
      ? t("ended")
      : selected
        ? t("running")
        : t("detached");

  return (
    <section className="remote-terminal" aria-label={t("region")}>
      {!onControlsChange && (
        <>
          <header className="remote-terminal-bar">
            <select
              aria-label={t("choose")}
              value={selected ?? ""}
              disabled={opening || !enabled || terminals.length === 0}
              onChange={(event) => event.target.value && open(event.target.value)}
            >
              {selected && !terminals.some((item) => item.id === selected) ? (
                <option value={selected}>{t("endedOption")}</option>
              ) : null}
              {terminals.length === 0 ? <option value="">{t("none")}</option> : null}
              {terminals.map((item) => (
                <option key={item.id} value={item.id}>
                  {terminalLabel(item, language)}
                </option>
              ))}
            </select>
            {enabled ? (
              <span
                className="remote-terminal-status"
                role="status"
                data-state={
                  opening ? "connecting" : ended ? "ended" : selected ? "running" : "detached"
                }
              >
                {status}
              </span>
            ) : null}
            <button type="button" disabled={opening || !enabled} onClick={create}>
              {opening ? t("connecting") : t("create")}
            </button>
            {enabled ? (
              <button type="button" className="ghost" disabled={!selected || ended} onClick={kill}>
                {t("kill")}
              </button>
            ) : null}
          </header>
          {enabled === false ? (
            <p className="remote-terminal-note">{t("disabled")}</p>
          ) : message ? (
            <p className="remote-terminal-note">{message}</p>
          ) : null}
        </>
      )}
      <div className="remote-terminal-stage" hidden={enabled === false}>
        <div ref={hostRef} className="remote-terminal-screen" />
        <button
          type="button"
          className="remote-terminal-latest"
          hidden={!reading}
          aria-label={t("latest")}
          onPointerDown={keepFocus}
          onClick={jumpToLatest}
        >
          <span aria-hidden="true">↓</span> {t("latestShort")}
        </button>
      </div>
      <div
        className="remote-terminal-keys"
        role="toolbar"
        aria-label={t("keys")}
        hidden={enabled === false}
      >
        <button
          type="button"
          data-key="keyboard"
          aria-label={t("keyboard")}
          aria-pressed={typing}
          className={typing ? "active" : undefined}
          disabled={!typing && !live}
          onPointerDown={keepFocus}
          onClick={toggleKeyboard}
        >
          <KeyboardIcon />
        </button>
        <button
          type="button"
          data-key="ctrl"
          className={ctrl ? "active" : undefined}
          aria-pressed={ctrl}
          disabled={!live}
          onPointerDown={keepFocus}
          onClick={toggleCtrl}
        >
          Ctrl
        </button>
        {KEYS.map((key) => (
          <button
            key={key.id}
            type="button"
            data-key={key.id}
            disabled={!live}
            onPointerDown={keepFocus}
            onClick={() => pressKey(key)}
          >
            {key.label}
          </button>
        ))}
      </div>
    </section>
  );
}
