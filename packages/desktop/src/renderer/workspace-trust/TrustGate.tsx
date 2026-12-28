import React, { useLayoutEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { ProjectTrustSummary } from "@cjhyy/code-shell-core/internal";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";
import { createDialogFocusLease, useDialogFocus } from "../ui/useDialogFocus";
import { readWhenHostBusy } from "./readWhenHostBusy";
import { failedReadCanStayQuiet, knownTrustLevel, rememberTrustLevel } from "./trustDecisionCache";
import { trustSummaryLines } from "./trustSummaryLines";

/** Background re-reads after a failed read was answered from the known decision. */
const QUIET_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];

interface Props {
  projectPath: string | null;
  onDecide: (level: "trusted" | "untrusted") => void;
  /** Re-prompt roots that were previously marked view-only before they become primary. */
  promptWhenUntrusted?: boolean;
  /** The user opened it to change the decision: it asks whatever that is, and can be left. */
  onCancel?: () => void;
}

interface TrustView {
  root: string;
  unknown: boolean;
  /** Null until it arrives. */
  risks: ProjectTrustSummary | "failed" | null;
  readError: string | null;
  decisionError: string | null;
}
interface TrustScope {
  root: string;
  controller: AbortController;
}

export function TrustGate({ projectPath, onDecide, promptWhenUntrusted = false, onCancel }: Props) {
  const { t } = useT();
  const toast = useToast();
  const requested = onCancel !== undefined;
  const [view, setView] = useState<TrustView | null>(null);
  const [reload, setReload] = useState(0);
  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState(false);
  const scope = useRef<TrustScope | null>(null);
  const decision = useRef<object | null>(null);
  const readPending = useRef(false);
  const quietRetries = useRef<{ root: string; attempts: number } | null>(null);
  /** Opened view-only in this window, although Main could not save that or say what it has saved. */
  const viewOnlyHere = useRef(new Map<string, "unsaved" | "unread">());
  const focusLease = useRef<ReturnType<typeof createDialogFocusLease> | null>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const viewOnlyButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const handoff = useRef<HTMLButtonElement | null>(null);
  const currentView = view?.root === projectPath ? view : null;
  const open = !!currentView && (currentView.unknown || !!currentView.readError);
  const dialogFocus = useDialogFocus(open, focusLease.current?.opener, focusLease.current);

  useLayoutEffect(() => {
    if (!projectPath) return;
    const focused = document.activeElement;
    const lease = createDialogFocusLease(
      focused instanceof HTMLElement && focused !== document.body ? focused : null,
    );
    focusLease.current = lease;
    lease.start();
    return () => {
      lease.cancel();
      lease.dispose();
    };
  }, [projectPath, promptWhenUntrusted]);

  useLayoutEffect(() => {
    decision.current = null;
    handoff.current = null;
    setPending(false);
    if (!projectPath) {
      scope.current = null;
      readPending.current = false;
      setReading(false);
      setView(null);
      return;
    }
    const controller = new AbortController();
    const request: TrustScope = { root: projectPath, controller };
    scope.current = request;
    const isCurrent = () => !request.controller.signal.aborted && scope.current === request;
    let quietRetryTimer: ReturnType<typeof setTimeout> | undefined;
    readPending.current = true;
    setReading(true);
    // A retry keeps its error and button mounted until a real response arrives.
    setView((previous) => (previous?.root === projectPath && previous.readError ? previous : null));
    const reading = requested
      ? Promise.resolve(null)
      : readWhenHostBusy(() => window.codeshell.getTrust(request.root), controller.signal);
    void reading
      .then((trust) => {
        if (!isCurrent()) return;
        quietRetries.current = null;
        if (trust) rememberTrustLevel(request.root, trust);
        if (document.activeElement === retryButton.current) handoff.current = retryButton.current;
        const held = viewOnlyHere.current.get(request.root);
        // "unread" stood in for a question nobody could put. It can be put now.
        if (trust && (trust !== "unknown" || held === "unread"))
          viewOnlyHere.current.delete(request.root);
        const unknown =
          !trust ||
          (promptWhenUntrusted ? trust !== "trusted" : trust === "unknown" && held !== "unsaved");
        setView({ root: request.root, unknown, risks: null, readError: null, decisionError: null });
        if (unknown) {
          const setRisks = (risks: TrustView["risks"]) => {
            if (isCurrent())
              setView((previous) =>
                previous?.root === request.root && previous.unknown
                  ? { ...previous, risks }
                  : previous,
              );
          };
          // The explicit trust decision stays available without the summary.
          void readWhenHostBusy(
            () => window.codeshell.getTrustRisks(request.root),
            controller.signal,
          ).then(setRisks, () => setRisks("failed"));
        } else if (!retryButton.current) focusLease.current?.dispose();
      })
      .catch((error) => {
        if (!isCurrent()) return;
        // A slow or failed re-read of an already-decided project keeps that
        // decision quietly and re-reads in the background. Without a known
        // decision (or when it would prompt anyway) the user must re-read.
        if (
          !request.controller.signal.aborted &&
          (failedReadCanStayQuiet(knownTrustLevel(request.root), promptWhenUntrusted) ||
            (!promptWhenUntrusted && viewOnlyHere.current.has(request.root)))
        ) {
          const retries =
            quietRetries.current?.root === request.root
              ? quietRetries.current
              : { root: request.root, attempts: 0 };
          quietRetries.current = retries;
          setView((previous) =>
            previous?.root === request.root && previous.readError ? null : previous,
          );
          const delay = QUIET_RETRY_DELAYS_MS[retries.attempts];
          if (delay !== undefined) {
            retries.attempts += 1;
            quietRetryTimer = setTimeout(() => {
              if (isCurrent()) setReload((value) => value + 1);
            }, delay);
          }
          return;
        }
        setView({
          root: request.root,
          unknown: false,
          risks: null,
          readError: error instanceof Error ? error.message : String(error),
          decisionError: null,
        });
      })
      .finally(() => {
        if (isCurrent()) {
          readPending.current = false;
          setReading(false);
        }
      });
    return () => {
      if (quietRetryTimer !== undefined) clearTimeout(quietRetryTimer);
      scope.current = null;
      controller.abort();
    };
  }, [projectPath, promptWhenUntrusted, requested, reload]);

  useLayoutEffect(() => {
    const source = handoff.current;
    handoff.current = null;
    if (
      source &&
      !source.isConnected &&
      document.activeElement === document.body &&
      currentView?.unknown &&
      focusLease.current?.ownsFocus
    )
      viewOnlyButton.current?.focus();
  }, [currentView]);

  const retryRead = () => {
    if (readPending.current || !currentView?.readError) return;
    readPending.current = true;
    setReload((value) => value + 1);
  };
  /** Main denies writes to a project without a saved answer, so view-only can go on without one. */
  const openViewOnly = (request: TrustScope, reason: "unsaved" | "unread") => {
    viewOnlyHere.current.set(request.root, reason);
    request.controller.abort();
    readPending.current = false;
    setReading(false);
    setView(null);
    onDecide("untrusted");
  };
  const decide = async (level: "trusted" | "untrusted") => {
    const request = scope.current;
    if (
      !request ||
      request.controller.signal.aborted ||
      request.root !== projectPath ||
      !currentView?.unknown ||
      decision.current ||
      readPending.current
    )
      return;
    const operation = {};
    decision.current = operation;
    const isCurrent = () => !request.controller.signal.aborted && scope.current === request;
    setPending(true);
    setView((previous) => previous && { ...previous, decisionError: null });
    try {
      await window.codeshell.setTrust(request.root, level);
      rememberTrustLevel(request.root, level);
      if (!isCurrent()) return;
      onDecide(level);
      if (isCurrent()) {
        setView((previous) => previous && { ...previous, unknown: false });
        request.controller.abort();
      }
    } catch (cause) {
      if (!isCurrent()) return;
      const error = cause instanceof Error ? cause.message : String(cause);
      if (level === "untrusted") {
        toast({ message: t("auto.trust.viewOnlyUnsaved", { error }), variant: "error" });
        openViewOnly(request, "unsaved");
      } else setView((previous) => previous && { ...previous, decisionError: error });
    } finally {
      if (scope.current === request && decision.current === operation) {
        decision.current = null;
        setPending(false);
      }
    }
  };

  if (!open || !currentView) return null;
  const { risks } = currentView;
  const riskLines = risks && risks !== "failed" ? trustSummaryLines(risks, t) : [];
  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onCancel?.()}>
      <DialogContent
        ref={dialogFocus.contentRef}
        data-dialog-focus-owner={dialogFocus.focusOwnerId}
        onCloseAutoFocus={dialogFocus.onCloseAutoFocus}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (currentView.readError
            ? retryButton.current
            : requested
              ? cancelButton.current
              : viewOnlyButton.current
          )?.focus();
        }}
        className="flex max-h-[calc(100dvh-2rem)] min-w-0 max-w-lg flex-col gap-0 overflow-hidden p-0"
        showClose={false}
        onEscapeKeyDown={(event) => !requested && event.preventDefault()}
        onPointerDownOutside={(event) => !requested && event.preventDefault()}
      >
        <DialogHeader className="shrink-0 border-b border-border/70 px-5 py-4 [@media(max-height:20rem)]:px-3 [@media(max-height:20rem)]:py-2">
          <DialogTitle>
            {t(currentView.readError ? "auto.trust.readErrorTitle" : "auto.trust.title")}
          </DialogTitle>
        </DialogHeader>
        {(currentView.readError || currentView.decisionError) && (
          <p
            role="alert"
            tabIndex={0}
            data-dialog-scroll
            className="mx-5 mt-3 min-h-5 max-h-[25dvh] overflow-y-auto overscroll-contain text-sm text-status-err [overflow-wrap:anywhere] [@media(max-height:20rem)]:mx-3 [@media(max-height:20rem)]:mt-2"
          >
            {t(currentView.readError ? "auto.trust.readError" : "auto.trust.decisionError", {
              error: currentView.readError ?? currentView.decisionError ?? "",
            })}
          </p>
        )}
        <div
          role="region"
          tabIndex={0}
          data-dialog-scroll
          aria-label={t("auto.trust.details")}
          className="min-h-0 min-w-0 space-y-4 overflow-y-auto overscroll-contain p-5 [overflow-wrap:anywhere] [@media(max-height:20rem)]:min-h-12 [@media(max-height:20rem)]:p-2"
        >
          <DialogDescription className="leading-relaxed">
            {t(currentView.readError ? "auto.trust.readErrorDescription" : "auto.trust.body")}
          </DialogDescription>
          <div className="break-all rounded-md bg-muted px-3 py-2 font-mono text-xs text-muted-foreground">
            {currentView.root}
          </div>
          {risks ? (
            riskLines.length > 0 ? (
              <div className="rounded-md border border-status-warn/40 bg-status-warn/10 px-3 py-2">
                <p className="mb-1.5 text-xs font-medium text-foreground">
                  {t("auto.trust.risksTitle")}
                </p>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {riskLines.map((line, i) => (
                    <li key={i} className="break-all">
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t(risks === "failed" ? "auto.trust.risksFailed" : "auto.trust.risksNone")}
              </p>
            )
          ) : null}
          {currentView.readError && reading && (
            <p role="status" className="text-sm text-muted-foreground">
              {t("auto.trust.reading")}
            </p>
          )}
        </div>
        <DialogFooter className="shrink-0 flex-col gap-2 border-t border-border/70 p-4 sm:flex-row sm:space-x-0 [@media(max-height:20rem)]:gap-1 [@media(max-height:20rem)]:p-2 [@media(max-height:20rem)]:[&_button]:h-8 [@media(max-height:20rem)]:[&_button]:text-xs">
          {requested && (
            <Button
              ref={cancelButton}
              variant="ghost"
              aria-disabled={pending}
              onClick={() => !pending && onCancel()}
            >
              {t("common.cancel")}
            </Button>
          )}
          <Button
            ref={viewOnlyButton}
            variant="default"
            aria-disabled={pending}
            aria-busy={pending}
            onClick={() => {
              if (!currentView.readError) void decide("untrusted");
              else if (scope.current) openViewOnly(scope.current, "unread");
            }}
          >
            {t("auto.trust.viewOnly")}
          </Button>
          {/* Keys keep focus on a retry from landing on the button that grants trust. */}
          {currentView.readError ? (
            <Button
              key="retry"
              ref={retryButton}
              variant="solid"
              aria-disabled={reading}
              aria-busy={reading}
              onClick={retryRead}
            >
              {reading && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {t("auto.trust.retryRead")}
            </Button>
          ) : (
            <Button
              key="trust"
              variant="solid"
              aria-disabled={pending}
              aria-busy={pending}
              onClick={() => void decide("trusted")}
            >
              {t("auto.trust.trustContinue")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
