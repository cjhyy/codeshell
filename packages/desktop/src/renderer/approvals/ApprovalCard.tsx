import { approvalDetails, approvalText } from "@cjhyy/code-shell-session-client";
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
import { isPanelTaskSessionId } from "../../shared/panel-apps";
import { protectedApp, readProtectedAppPresentation } from "../../shared/protected-apps";
import { ProtectedAppRiskNote } from "./ProtectedAppRisk";
import {
  COMPUTER_USE_RUNTIME_LABEL,
  readComputerUseApprovalPresentation,
} from "../../shared/computer-use-approval";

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
  /** Past its deadline: shown, but no decision is offered or sent. */
  expired?: boolean;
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

function ApprovalCardBody({ envelope, onDecide, allowScopes = true, expired = false }: Props) {
  const { t } = useT();
  const { request } = envelope;
  const [showRaw, setShowRaw] = useState(true);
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
  const details = approvalDetails(request.args, request.description);
  const summary = details.tooLong
    ? ""
    : request.toolName === "ReadSource"
      ? approvalText(sourceSummary(request, t))
      : details.summary;
  // A computer-use call of Claude Code / Codex says what it is about to control.
  const protectedUse = protectedAppWording(request, t);
  const computerUse = protectedUse ?? computerUseWording(request, t);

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
    if (decided || expired || submittingRef.current || (kind === "approve" && details.tooLong))
      return;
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
          {approvalText(computerUse?.title ?? toolLabel(request))}
        </span>
        <RiskPill level={risk} />
        {isPanelTaskSessionId(envelope.sessionId) && (
          <span className="col-span-2 text-xs text-muted-foreground">
            {t("activityApprovals.panelTask")}
          </span>
        )}
        {(computerUse?.description ?? details.description) && (
          <span className="col-span-2 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {computerUse?.description ?? details.description}
          </span>
        )}
      </div>
      {protectedUse ? (
        <ProtectedAppRiskNote risk={protectedUse.risk} className="mt-2" />
      ) : (
        <div className="mt-2 break-all font-mono text-sm">{summary}</div>
      )}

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
            {details.parameters}
          </pre>
        )}
      </div>

      {error && (
        <p
          role="alert"
          className="mt-3 break-words text-xs text-status-err [overflow-wrap:anywhere]"
        >
          {error === t("activityApprovals.handled")
            ? error
            : `${t("activityApprovals.failed")} ${error}`}
        </p>
      )}
      {submitting ? (
        <div role="status" className="mt-3 flex items-center gap-1.5 text-sm text-muted-foreground">
          <LoaderCircle size={15} className="animate-spin" aria-hidden />
          <span>{t("activityApprovals.submitting")}</span>
        </div>
      ) : expired && !decided ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {t("activityApprovals.expired")}
        </p>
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
          {details.tooLong ? (
            <p role="alert">{t("auto.approvalCard.tooLong")}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => approve("once")}>
                {protectedUse ? t("auto.protectedApp.once") : t("auto.approvalCard.approveOnce")}
              </Button>
              {sessionOption && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    approve(sessionOption.scope, sessionOption.pathScope, sessionOption.label)
                  }
                >
                  {protectedUse ? t("auto.protectedApp.session") : sessionOption.label}
                </Button>
              )}
              {moreOptions.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("auto.approvalCard.selectScope")}
                    >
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
          )}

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

/** The driver action in the user's language; one without a translation keeps its own name. */
function computerUseAction(name: string, t: TFunction): string {
  const key = `auto.approvalCard.computerUse.action.${name}`;
  // The action comes from the request, so its key is not statically known.
  const known = t(key as Parameters<TFunction>[0]);
  return known === key ? name : known;
}

/** A question about an application computer use may not touch on its own. */
function protectedAppWording(req: ApprovalRequestEnvelope["request"], t: TFunction) {
  const asked = readProtectedAppPresentation((req as { protectedApp?: unknown }).protectedApp);
  if (!asked) return undefined;
  const { name: app, risk } = protectedApp(asked.app);
  return {
    risk,
    title: t("auto.protectedApp.title", { app }),
    description: asked.action
      ? t("auto.protectedApp.descriptionAction", {
          app,
          action: computerUseAction(asked.action, t),
        })
      : t("auto.protectedApp.description", { app }),
  };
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
  const action = computerUseAction(presentation.action, t);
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

/** An MCP tool goes by its own name and its server's: the registered one can hide both. */
function toolLabel({ mcp, toolName }: ApprovalRequestEnvelope["request"]): string {
  return mcp ? `${mcp.server} · ${mcp.tool}` : toolName;
}

function sourceSummary(req: ApprovalRequestEnvelope["request"], t: TFunction): string {
  const args = (req.args ?? {}) as Record<string, unknown>;
  return t("auto.approvalCard.readSourceSummary", {
    source: stringArg(args.source),
    scope: stringArg(args.scope),
    resource: stringArg(args.resource),
  });
}

function stringArg(value: unknown): string {
  return typeof value === "string" && value ? value : "—";
}
