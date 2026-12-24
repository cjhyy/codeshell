import React, { useEffect, useRef, useState } from "react";
import { Bell, BellRing } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "../ui/IconButton";
import { useT, type TFunction } from "../i18n";
import type { PetSessionBellState } from "@cjhyy/code-shell-pet/browser";
import type { PetApi } from "../../preload/pet-api";

type BellApi = Pick<PetApi, "getSessionBell" | "setSessionBell" | "onNoticesChanged">;

function bellApi(): BellApi | undefined {
  try {
    return window.codeshell?.pet;
  } catch {
    return undefined;
  }
}

/**
 * The hidden-window "agent done" notification, unless a notice rule of this
 * Session asks for its "done" outcome (or just fired): main's notice router
 * owns that outcome then, with its own presence, quiet hours and dedupe, so
 * the renderer never adds a second notification beside it. A rule that only
 * watches failures or blocks leaves a normal finish to the renderer.
 */
export async function notifyAgentDone(
  sessionId: string | null | undefined,
  input: { title: string; body: string },
  deps: {
    bell?: Pick<PetApi, "getSessionBell">;
    notify: (input: { title: string; body: string }) => Promise<unknown>;
  } = { bell: bellApi(), notify: (input) => window.codeshell.notify(input) },
): Promise<void> {
  const getBell = deps.bell?.getSessionBell;
  if (sessionId && getBell) {
    let bell: PetSessionBellState | undefined;
    try {
      bell = await getBell(sessionId);
    } catch {
      // Unknown: notify as before rather than stay silent.
      bell = undefined;
    }
    if (bell?.firedRecently || (bell?.on && bell.watchesDone)) return;
  }
  await deps.notify(input);
}

/**
 * Only someone else's rule watches the Session (Mimi's delegation, or an IM
 * chat watching it): shown, but not the bell's to switch off.
 */
export function isDelegatedOnly(state: PetSessionBellState): boolean {
  return state.on && (state.origin === "delegation" || state.origin === "watch");
}

/** Who set the Session's rules up, as main reports it (never guessed from text). */
function sourcesText(state: PetSessionBellState, t: TFunction): string {
  if (!state.sources?.length) return "";
  return t("pet.notices.bellSources", {
    sources: state.sources
      .map((source) => t(`pet.notices.bellSource.${source}`))
      .join(t("pet.notices.bellSourceSeparator")),
  });
}

/** The bell's tooltip: what will happen, who set it up, and whether that IM can deliver yet. */
export function sessionBellLabel(state: PetSessionBellState, t: TFunction): string {
  if (!state.on) return t("pet.notices.bellOff");
  if (isDelegatedOnly(state))
    return (
      t(state.origin === "watch" ? "pet.notices.bellWatched" : "pet.notices.bellDelegated") +
      sourcesText(state, t)
    );
  const target = state.imLabel ?? t("pet.notices.bellDesktop");
  const label = t("pet.notices.bellOn", { target });
  const ready =
    state.imLabel && state.ready && state.ready !== "ready"
      ? t("pet.notices.bellNotReady", { target: state.imLabel })
      : "";
  return label + ready + sourcesText(state, t);
}

export function SessionNoticeBellButton({
  state,
  pending = false,
  error,
  onToggle,
  showLabel = false,
}: {
  showLabel?: boolean;
  state: PetSessionBellState;
  pending?: boolean;
  error?: string | null;
  onToggle: () => void;
}) {
  const { t } = useT();
  const label = error
    ? `${sessionBellLabel(state, t)} · ${t("pet.notices.bellFailed", { error })}`
    : sessionBellLabel(state, t);
  const notReady = state.on && !!state.imLabel && !!state.ready && state.ready !== "ready";
  const readOnly = isDelegatedOnly(state);
  if (showLabel) {
    const Icon = state.on ? BellRing : Bell;
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-2 gap-2"
        data-session-bell={readOnly ? "delegated" : state.on ? "on" : "off"}
        aria-pressed={state.on}
        disabled={pending || readOnly}
        title={label}
        onClick={onToggle}
      >
        <Icon size={14} aria-hidden="true" />
        {t(state.on ? "pet.work.watchingSession" : "pet.work.watchSession")}
      </Button>
    );
  }
  return (
    <IconButton
      label={label}
      active={state.on}
      disabled={pending}
      // Read-only stays hoverable (a disabled button shows no tooltip).
      aria-disabled={readOnly || undefined}
      data-session-bell={readOnly ? "delegated" : state.on ? "on" : "off"}
      data-session-bell-origin={state.on ? state.origin : undefined}
      data-session-bell-ready={notReady ? "not-ready" : undefined}
      onClick={readOnly ? undefined : onToggle}
    >
      {state.on ? (
        <BellRing
          size={14}
          className={
            readOnly ? "text-muted-foreground" : notReady ? "text-status-warn" : "text-primary"
          }
        />
      ) : (
        <Bell size={14} />
      )}
    </IconButton>
  );
}

interface SessionBell {
  sessionId: string;
  bell: PetSessionBellState;
}

/**
 * "Tell me when this Session is done" for the open work Session. Main answers
 * `available: false` for Sessions it cannot watch (Mimi's own, external
 * runtimes, unknown ids), and the bell then stays hidden. `refreshKey`
 * re-reads it (e.g. when a run ends). Every reply is kept with the Session it
 * was for, so a late answer about the previous Session is never shown or
 * toggled from.
 */
export function SessionNoticeBell({
  sessionId,
  refreshKey,
  showLabel,
}: {
  sessionId: string | null | undefined;
  refreshKey?: unknown;
  showLabel?: boolean;
}) {
  const { t } = useT();
  const [state, setState] = useState<SessionBell | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<{ sessionId: string; message: string } | null>(null);
  const request = useRef(0);
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;

  useEffect(() => {
    const api = bellApi();
    if (!sessionId || !api?.getSessionBell) return;
    let alive = true;
    const load = (): void => {
      const id = ++request.current;
      api.getSessionBell!(sessionId).then(
        (bell) => {
          if (alive && id === request.current) setState({ sessionId, bell });
        },
        () => {
          if (alive && id === request.current) setState(null);
        },
      );
    };
    load();
    const off = api.onNoticesChanged?.(load);
    return () => {
      alive = false;
      // Whatever is still in flight belongs to this Session; drop it.
      request.current += 1;
      off?.();
    };
  }, [sessionId, refreshKey]);

  const bell = state && state.sessionId === sessionId ? state.bell : null;
  if (!sessionId || !bell?.available) return null;
  const busy = pending === sessionId;
  const toggle = (): void => {
    const api = bellApi();
    if (!api?.setSessionBell || busy || isDelegatedOnly(bell)) return;
    const target = sessionId;
    const id = ++request.current;
    setPending(target);
    setError(null);
    api.setSessionBell(target, !bell.on).then(
      (next) => {
        if (id === request.current && currentSession.current === target)
          setState({ sessionId: target, bell: next });
        setPending((current) => (current === target ? null : current));
      },
      (cause: unknown) => {
        if (currentSession.current === target)
          setError({
            sessionId: target,
            message: cause instanceof Error ? cause.message : String(cause),
          });
        setPending((current) => (current === target ? null : current));
      },
    );
  };
  return (
    // The title bar is a window drag region; the bell must opt back out.
    <span style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
      <SessionNoticeBellButton
        showLabel={showLabel}
        state={bell}
        pending={busy}
        error={error?.sessionId === sessionId ? error.message : null}
        onToggle={toggle}
      />
      {showLabel && error?.sessionId === sessionId && (
        <span role="alert" className="block text-xs text-status-err">
          {t("pet.notices.bellFailed", { error: error.message })}
        </span>
      )}
    </span>
  );
}
