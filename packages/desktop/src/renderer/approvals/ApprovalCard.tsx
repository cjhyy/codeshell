import React, { useId, useRef, useState } from "react";
import { ChevronDown, Check, LoaderCircle, X } from "lucide-react";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import { RiskPill, riskFor } from "./RiskPill";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import {
  approveOptionsFor,
  offeredApproveOptions,
  type ApproveChoice,
  type ApprovePathScope,
} from "./approvalDecision";
import { useT, type TFunction } from "../i18n/I18nProvider";
import { translate } from "../i18n/translate";
import { loadUILanguage } from "../uiLanguage";
import { approvalKey } from "./approvalRecords";
import {
  COMPUTER_USE_RUNTIME_LABEL,
  readComputerUseApprovalPresentation,
} from "../../shared/computer-use-approval";
import { readBrowserConfirmation } from "../../shared/browser-confirmation";

const DENY_PRESETS = [
  "looks unsafe",
  "not in scope",
  "wrong target",
  "ask again with different approach",
];

interface Props {
  envelope: ApprovalRequestEnvelope;
  /** Remote transport supports explicit decisions for this request only. */
  allowScopes?: boolean;
  /**
   * `scope` is the approve range (once/session/project) and `pathScope` the
   * optional path narrowing (file/dir/tool, file tools only); both omitted on
   * deny. App threads them into the engine's ApprovalResult.
   */
  onDecide: (
    decision: "approve" | "deny",
    reason?: string,
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
  ) => void | Promise<void>;
}

/** Short confirmation shown after the decision has been accepted. */
export function decidedLabel(d: {
  kind: "approve" | "deny";
  scope?: ApproveChoice;
  label?: string;
}): string {
  const lang = loadUILanguage();
  if (d.kind === "deny") return translate(lang, "auto.approvalCard.denied");
  if (d.scope && d.scope !== "once")
    return translate(lang, "auto.approvalCard.approvedScope", { label: d.label ?? d.scope });
  return translate(lang, "auto.approvalCard.approved");
}

export function ApprovalCard(props: Props) {
  // Chat surfaces can keep the same card mounted while switching sessions.
  // A reused worker request ID must not carry a previous card's decision.
  return <ApprovalCardBody key={approvalKey(props.envelope)} {...props} />;
}

function ApprovalCardBody({ envelope, onDecide, allowScopes = true }: Props) {
  const { t } = useT();
  const { request } = envelope;
  const [showRaw, setShowRaw] = useState(false);
  const rawArgsId = useId();
  const [denyReason, setDenyReason] = useState<string>("");
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decided, setDecided] = useState<{
    kind: "approve" | "deny";
    scope?: ApproveChoice;
    label?: string;
  } | null>(null);
  const argsJson = JSON.stringify(request.args ?? {});
  // Engine supplies riskLevel authoritatively; fall back to heuristic
  // only if missing (e.g. older worker versions).
  const risk =
    (request.riskLevel as "low" | "medium" | "high" | undefined) ??
    riskFor(request.toolName, argsJson);
  // A computer-use call of Claude Code / Codex says what it is about to control;
  // a browser confirmation says what is about to be done in which page.
  const browserConfirm = browserConfirmWording(request, t);
  const worded = computerUseWording(request, t) ?? browserConfirm;
  // A browser confirmation has no command of its own to show underneath.
  const summary = browserConfirm ? "" : summarizeRequest(request, t);

  // Path-scoped options for file tools (Write/Edit) — pulls file_path so the
  // menu can offer "this file / this dir / all paths".
  const filePath =
    typeof (request.args as Record<string, unknown>)?.file_path === "string"
      ? ((request.args as Record<string, unknown>).file_path as string)
      : undefined;
  const options = offeredApproveOptions(
    approveOptionsFor(request.toolName, filePath),
    envelope,
    allowScopes,
  );
  // Promote the first "session" grant to its own visible button (the common
  // "stop asking me this session" case); everything else (项目, path-scoped
  // file/dir grants) folds into the 更多范围 ▾ menu. "once" is its own button.
  const sessionOption = options.find((o) => o.scope === "session");
  const moreOptions = options.filter((o) => o.scope !== "once" && o !== sessionOption);

  const submit = async (
    kind: "approve" | "deny",
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
    label?: string,
  ): Promise<void> => {
    // The ref also blocks a second click before React has committed the first.
    if (decided || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = onDecide(
        kind,
        kind === "deny" ? denyReason || undefined : undefined,
        scope,
        pathScope,
      );
      if (result) await result;
      setDecided({ kind, scope, label });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };
  const approve = (scope: ApproveChoice, pathScope?: ApprovePathScope, label?: string): void => {
    void submit("approve", scope, pathScope, label);
  };
  const deny = (): void => {
    void submit("deny");
  };

  return (
    <div className="min-w-0 rounded-lg border bg-card p-3 text-card-foreground shadow-sm">
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1">
        <span className="min-w-0 font-mono text-sm font-semibold [overflow-wrap:anywhere]">
          {worded?.title ?? request.toolName}
        </span>
        <RiskPill level={risk} />
        {(worded?.description ?? request.description) && (
          <span className="col-span-2 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {worded?.description ?? request.description}
          </span>
        )}
        {browserConfirm && (
          <span className="col-span-2 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {browserConfirm.note}
          </span>
        )}
      </div>
      {summary && <div className="mt-2 break-all font-mono text-sm">{summary}</div>}

      <button
        type="button"
        aria-expanded={showRaw}
        aria-controls={rawArgsId}
        className="mt-2 rounded-sm text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setShowRaw((s) => !s)}
      >
        {showRaw ? t("auto.approvalCard.hideRaw") : t("auto.approvalCard.showRaw")}
      </button>
      <div id={rawArgsId} hidden={!showRaw}>
        {showRaw && (
          <pre
            tabIndex={0}
            aria-label={t("auto.approvalCard.rawArgs")}
            className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-3 text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
          >
            {JSON.stringify(request.args ?? {}, null, 2)}
          </pre>
        )}
      </div>

      {error && (
        <p
          role="alert"
          className="mt-3 break-words text-xs text-status-err [overflow-wrap:anywhere]"
        >
          {t("activityApprovals.failed")} {error}
        </p>
      )}
      {submitting ? (
        <div role="status" className="mt-3 flex items-center gap-1.5 text-sm text-muted-foreground">
          <LoaderCircle size={15} className="animate-spin" aria-hidden />
          <span>{t("activityApprovals.submitting")}</span>
        </div>
      ) : decided ? (
        <div
          className={
            "mt-3 flex items-center gap-1.5 text-sm " +
            (decided.kind === "approve" ? "text-status-ok" : "text-status-err")
          }
        >
          {decided.kind === "approve" ? <Check size={15} /> : <X size={15} />}
          <span>{decidedLabel(decided)}</span>
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {/* Approve row. The two most-used scopes are explicit buttons so
              "本会话一直允许" is visible at a glance (it used to be buried in a
              ▾ menu). Any extra scopes — "本项目", or the file/dir path-scoped
              grants for Write/Edit — fold into the "更多范围 ▾" menu. */}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => approve("once")}>
              {t("auto.approvalCard.approveOnce")}
            </Button>
            {sessionOption && (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  approve(sessionOption.scope, sessionOption.pathScope, sessionOption.label)
                }
              >
                {sessionOption.label}
              </Button>
            )}
            {moreOptions.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost" aria-label={t("auto.approvalCard.selectScope")}>
                    {t("auto.approvalCard.moreScope")} <ChevronDown size={14} className="ml-1" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-w-[18rem]">
                  {moreOptions.map((o) => (
                    <DropdownMenuItem
                      key={`${o.scope}:${o.pathScope ?? "tool"}`}
                      className="flex flex-col items-start gap-0"
                      onSelect={() => approve(o.scope, o.pathScope, o.label)}
                    >
                      <span>{o.label}</span>
                      {o.hint && <span className="text-xs text-muted-foreground">{o.hint}</span>}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>

          {/* Deny row — clearly labelled and separated so the reason picker is
              never mistaken for a generic "type your decision" box (it only
              ever feeds the 拒绝 button). */}
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
            <Button size="sm" variant="ghost" className="text-status-err" onClick={deny}>
              {t("auto.approvalCard.deny")}
            </Button>
            <Select value={denyReason} onValueChange={setDenyReason}>
              <SelectTrigger className="h-8 w-[200px]">
                <SelectValue placeholder={t("auto.approvalCard.denyReasonPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {DENY_PRESETS.map((r) => (
                  <SelectItem key={r} value={r}>
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Title and description of a computer-use approval, worded from the structured
 * presentation Main attaches (`request.computerUse`). Undefined for every
 * other request, which keeps its own `toolName` / `description`.
 */
export function computerUseWording(
  req: ApprovalRequestEnvelope["request"],
  t: TFunction,
): { title: string; description: string } | undefined {
  const presentation = readComputerUseApprovalPresentation(
    (req as { computerUse?: unknown }).computerUse,
  );
  if (!presentation) return undefined;
  const actionKey = `auto.approvalCard.computerUse.action.${presentation.action}`;
  // The action comes from the request, so its key is not statically known.
  const known = t(actionKey as Parameters<TFunction>[0]);
  // An action without a translation keeps the driver's own name.
  const action = known === actionKey ? presentation.action : known;
  const target = presentation.app
    ? t("auto.approvalCard.computerUse.targetApp", { app: presentation.app })
    : presentation.pid === undefined
      ? undefined
      : presentation.windowId === undefined
        ? t("auto.approvalCard.computerUse.targetProcess", { pid: presentation.pid })
        : t("auto.approvalCard.computerUse.targetWindow", {
            pid: presentation.pid,
            window: presentation.windowId,
          });
  const runtime = COMPUTER_USE_RUNTIME_LABEL[presentation.runtime];
  return {
    title: t("auto.approvalCard.computerUse.title", { action }),
    description: target
      ? t("auto.approvalCard.computerUse.descriptionOn", { runtime, action, target })
      : t("auto.approvalCard.computerUse.description", { runtime, action }),
  };
}

/**
 * Title and description of a browser confirmation, worded from the structured
 * presentation Main attaches (`request.browserConfirm`): what is about to be
 * done, to which control, on which site, and why this one is always asked.
 * Undefined for every other request.
 */
export function browserConfirmWording(
  req: ApprovalRequestEnvelope["request"],
  t: TFunction,
): { title: string; description: string; note: string } | undefined {
  const confirmation = readBrowserConfirmation(
    (req as { browserConfirm?: unknown }).browserConfirm,
  );
  if (!confirmation) return undefined;
  const host = confirmation.host ?? t("auto.approvalCard.browserConfirm.thisPage");
  const actionKey = `auto.approvalCard.browserConfirm.action.${confirmation.action}`;
  // The action comes from the request, so its key is not statically known.
  const known = t(actionKey as Parameters<TFunction>[0]);
  const action = known === actionKey ? t("auto.approvalCard.browserConfirm.action.other") : known;
  const what = confirmation.secretInput
    ? t("auto.approvalCard.browserConfirm.secretInput", { host })
    : confirmation.element
      ? t("auto.approvalCard.browserConfirm.act", { host, action, element: confirmation.element })
      : t("auto.approvalCard.browserConfirm.actUnnamed", { host, action });
  return {
    title: t("auto.approvalCard.browserConfirm.title"),
    description: what,
    note: t("auto.approvalCard.browserConfirm.reason"),
  };
}

function summarizeRequest(req: ApprovalRequestEnvelope["request"], t: TFunction): string {
  const args = (req.args ?? {}) as Record<string, unknown>;
  if (req.toolName === "ReadSource") {
    return t("auto.approvalCard.readSourceSummary", {
      source: stringArg(args.source),
      scope: stringArg(args.scope),
      resource: stringArg(args.resource),
    });
  }
  const candidates: Array<keyof typeof args> = [
    "command",
    "file_path",
    "path",
    "url",
    "pattern",
    "query",
  ];
  for (const k of candidates) {
    const v = args[k];
    if (typeof v === "string") return v;
  }
  return req.toolName;
}

function stringArg(value: unknown): string {
  return typeof value === "string" && value ? value : "—";
}
