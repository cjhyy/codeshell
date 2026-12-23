import React, { useLayoutEffect, useRef, useState } from "react";
import { Check, Forward, Loader2, MessageSquare, X } from "lucide-react";
import type { SessionState } from "@cjhyy/code-shell-session-client";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n/I18nProvider";
import { contextTurns } from "../../contextSelection";
import { useScope } from "./scope";

export function useContextSelection(state: SessionState) {
  const { identity, actions, active } = useScope();
  const { t } = useT();
  const controls = actions.contextSelection;
  const {
    request,
    onChange,
    onSummarize: onSummarizeToNewSession,
    handoffCharLimit,
  } = controls ?? {};
  const [open, setOpen] = useState(false);
  const [selectedTurns, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [includeToolHistory, setIncludeToolHistory] = useState(false);
  const [selectionError, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const locked = useRef(false),
    previous = useRef(request),
    mounted = useRef(false);
  const ready = !!controls && !controls.busy && state.phase === "ready" && !state.syncing;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (previous.current === request) return;
    previous.current = request;
    if (request === undefined || open || !ready || !active()) return;
    setOpen(true);
    setSelected(new Set());
    setIncludeToolHistory(false);
    setError(undefined);
  }, [request, open, ready, active]);
  useLayoutEffect(() => {
    if (!open || !onChange) return;
    onChange(true);
    return () => onChange(false);
  }, [open, onChange]);

  if (!open || !controls) return;
  const selectionTurns = contextTurns(state.turns, state.visibleItems);
  const byId = new Map(selectionTurns.map((turn, index) => [turn.turnId, { ...turn, index }]));
  const chosen = selectionTurns.filter((turn) => selectedTurns.has(turn.turnId));
  const selectedTurnCount = selectedTurns.size;
  const selectionAligned = chosen.length === selectedTurnCount;
  const selectedHandoffChars = chosen.reduce(
    (sum, turn) => sum + (includeToolHistory ? turn.handoffChars : turn.conversationChars),
    0,
  );
  const handoffOverLimit =
    handoffCharLimit !== undefined && selectedHandoffChars > handoffCharLimit;
  const current = () => mounted.current && active();
  const editable = () => current() && ready && !locked.current;
  const closeContextSelection = () => {
    if (current() && !locked.current) setOpen(false);
  };
  const chooseTurn = (id: string) => {
    if (!editable()) return;
    setSelected((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const createContextPackage = async () => {
    if (
      !editable() ||
      !selectionAligned ||
      !chosen.length ||
      !state.incarnation ||
      state.watermark === undefined
    )
      return;
    locked.current = true;
    setPending(true);
    setError(undefined);
    try {
      const result = await window.codeshell.forkSession({
        sourceSessionId: identity.sessionId,
        mode: "selection",
        incarnation: state.incarnation,
        watermark: state.watermark,
        turnIds: chosen.map((turn) => turn.turnId),
        includeToolHistory,
      });
      if (result.mode !== "selection") throw Error("Unexpected fork response");
      const title = chosen[0]!.preview.trim().slice(0, 60);
      await controls.onCreated(
        title && !result.titleSuggestion ? { ...result, titleSuggestion: title } : result,
        { shouldActivate: current },
      );
      if (current()) setOpen(false);
    } catch (error) {
      if (current()) setError(error instanceof Error ? error.message : String(error));
    } finally {
      locked.current = false;
      if (current()) setPending(false);
    }
  };
  return {
    header: (
      <div className="shrink-0 border-b border-border/60 bg-card/40 px-4 py-3">
        <div className="mx-auto flex max-w-4xl items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-primary/10 bg-primary/5 text-primary">
            <Forward size={17} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold leading-5 text-foreground">
              {t("chat.contextPackage.title")}
            </h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("chat.contextPackage.hint")}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0 rounded-lg text-muted-foreground"
            aria-label={t("chat.contextPackage.cancelAria")}
            title={t("chat.contextPackage.cancel")}
            onClick={closeContextSelection}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        </div>
      </div>
    ),
    empty:
      !selectionTurns.length || !selectionAligned ? (
        <div className="cs-context-selection-state">
          <p className="text-sm font-medium text-foreground">
            {t(
              !selectionAligned ? "chat.contextPackage.alignRequired" : "chat.contextPackage.empty",
            )}
          </p>
          {!selectionTurns.length && (
            <p className="mt-2 max-w-64 text-xs leading-5 text-muted-foreground">
              {t("chat.contextPackage.emptyHint")}
            </p>
          )}
        </div>
      ) : null,
    wrap(id: string, children: React.ReactElement) {
      const turn = byId.get(id);
      if (!turn) return children;
      const selected = selectedTurns.has(id);
      return (
        <div
          key={id}
          className="cs-context-turn"
          data-context-turn-selected={selected ? "true" : "false"}
        >
          <button
            type="button"
            className="cs-context-turn-heading"
            aria-label={t("chat.contextPackage.turnAria", {
              number: turn.index + 1,
            })}
            aria-pressed={selected}
            data-context-turn-index={turn.index}
            disabled={pending || !ready}
            onClick={() => chooseTurn(id)}
          >
            <span
              className={
                "flex size-6 shrink-0 items-center justify-center rounded-lg border " +
                (selected
                  ? "border-primary/70 bg-primary/10 text-primary"
                  : "border-border bg-background text-muted-foreground")
              }
              aria-hidden="true"
            >
              {selected && <Check size={14} strokeWidth={2.5} />}
            </span>
            <span className="min-w-0 flex-1 text-left">
              <span className="block text-xs font-medium text-foreground">
                {t("chat.contextPackage.turnLabel", { number: turn.index + 1 })}
              </span>
              <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                {t("chat.contextPackage.turnIncludesReply")}
              </span>
            </span>
            {selected && (
              <span className="shrink-0 rounded-md bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary">
                {t("chat.contextPackage.turnSelected")}
              </span>
            )}
          </button>
          <div className="min-w-0 py-1">{children}</div>
        </div>
      );
    },
    footer: (
      <div className="cs-context-selection-footer shrink-0 border-t border-border/60 bg-card/50 px-4 py-3">
        <div className="mx-auto max-w-4xl">
          {selectionError && (
            <div
              className="mb-3 max-h-20 overflow-y-auto rounded-xl border border-status-err/20 bg-status-err/5 px-3 py-2 text-xs leading-5 text-status-err [overflow-wrap:anywhere]"
              role="alert"
            >
              {t("chat.contextPackage.failed", { error: selectionError })}
            </div>
          )}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 basis-48">
              <div
                className="flex items-center gap-2 text-xs font-medium text-foreground"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                <MessageSquare
                  size={14}
                  className="shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                {t("chat.contextPackage.selected", { count: selectedTurnCount })}
                {pending && <span className="sr-only">{t("chat.contextPackage.packaging")}</span>}
              </div>
              <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                {t(
                  selectedTurns.size === 0 && onSummarizeToNewSession
                    ? "chat.contextPackage.summaryHint"
                    : "chat.contextPackage.selectionHint",
                )}
              </p>
              {selectedTurnCount > 0 && (
                <label className="mt-2 flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground">
                  <input
                    type="checkbox"
                    className="size-3.5 shrink-0 accent-primary"
                    checked={includeToolHistory}
                    disabled={pending || !ready}
                    onChange={(event) => {
                      if (editable()) setIncludeToolHistory(event.currentTarget.checked);
                    }}
                  />
                  {t("chat.contextPackage.includeToolHistory")}
                </label>
              )}
              {handoffOverLimit && (
                <p className="mt-1 text-[11px] leading-4 text-amber-600" role="alert">
                  {t("chat.contextPackage.overLimit", {
                    selected: Math.ceil(selectedHandoffChars / 1000),
                    limit: Math.floor(handoffCharLimit / 1000),
                  })}
                </p>
              )}
            </div>
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={closeContextSelection}>
                {t("chat.contextPackage.cancel")}
              </Button>
              <Button
                size="sm"
                type="button"
                className="gap-1.5 rounded-lg bg-primary/5"
                data-context-action="merge"
                aria-busy={pending}
                disabled={
                  pending ||
                  !ready ||
                  (selectedTurns.size === 0 ? !onSummarizeToNewSession : !selectionAligned)
                }
                onClick={() => {
                  if (!editable()) return;
                  if (selectedTurns.size > 0) return void createContextPackage();
                  closeContextSelection();
                  onSummarizeToNewSession?.();
                }}
              >
                {pending ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Forward size={14} aria-hidden="true" />
                )}
                {pending
                  ? t("chat.contextPackage.packaging")
                  : selectedTurns.size === 0 && onSummarizeToNewSession
                    ? t("chat.contextPackage.summarize")
                    : t("chat.contextPackage.create")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    ),
  };
}
