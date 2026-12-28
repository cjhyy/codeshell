import React from "react";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import type { ApprovalRequestPayload } from "./protocol.js";
import { approvalToolName, summarizeApproval } from "../src/lib/riskClassify.js";
import { recommendedAskAnswer, recommendedAskLabels } from "../src/lib/messageMappers.js";
import { autoResolveText, formatRemaining, useNow } from "./deadline.js";
import { submitsOnEnter } from "./composer-input.js";

export function HubApprovalCard({
  payload,
  onDecide,
  busy,
  connected,
  hidden,
  onKeepWaiting,
}: {
  payload: ApprovalRequestPayload;
  busy: boolean;
  connected: boolean;
  hidden?: boolean;
  onDecide: (payload: ApprovalRequestPayload, approved: boolean, answer?: string) => void;
  /** Drop a model question's auto-resolve deadline (一直等); rejects on failure. */
  onKeepWaiting?: (payload: ApprovalRequestPayload) => Promise<void>;
}) {
  const { translate } = useWorkbenchLanguage();
  const [answer, setAnswer] = React.useState("");
  const [selected, setSelected] = React.useState<number[]>([]);
  const isAskUser = payload.request.toolName === "__ask_user__";
  // The host resolves an expired request itself; lock the card at the deadline
  // so a late click can't look like it still counts before that arrives.
  const deadline = typeof payload.expiresAt === "number" ? payload.expiresAt : undefined;
  const now = useNow(deadline);
  const expired = deadline !== undefined && now >= deadline;
  const locked = busy || !connected || expired;
  // Model questions: Skip instead of 拒绝, a recommended default, and 一直等.
  const skippable = isAskUser && payload.request.args.skippable === true;
  const recommended = skippable ? recommendedAskAnswer(payload.request.args) : undefined;
  const recommendedLabels = skippable ? recommendedAskLabels(payload.request.args) : [];
  const countdown =
    isAskUser && payload.request.args.keepWaitable === true && !expired && onKeepWaiting
      ? deadline
      : undefined;
  const keptWaiting = React.useRef(false);
  const keepWaiting = () => {
    if (countdown === undefined || keptWaiting.current || locked) return;
    keptWaiting.current = true;
    // A failed attempt must not disable 一直等 for good; the next try resends.
    void onKeepWaiting?.(payload).catch(() => {
      keptWaiting.current = false;
    });
  };
  const choices = (
    Array.isArray(payload.request.args.options) ? payload.request.args.options : []
  ).flatMap((option): { label: string; description?: string }[] => {
    if (typeof option === "string" && option.trim()) return [{ label: option }];
    if (
      option &&
      typeof option === "object" &&
      typeof option.label === "string" &&
      option.label.trim()
    )
      return [
        {
          label: option.label,
          description: typeof option.description === "string" ? option.description : undefined,
        },
      ];
    return [];
  });
  const optionsOnly = choices.length > 0 && payload.request.args.optionsOnly === true;
  const multiSelect = choices.length > 0 && payload.request.args.multiSelect === true;
  const customAnswer = answer.trim() ? `${choices.length ? "Other: " : ""}${answer.trim()}` : "";
  const submittedAnswer = multiSelect
    ? [
        ...choices.filter((_, index) => selected.includes(index)).map((choice) => choice.label),
        ...(!optionsOnly && customAnswer ? [customAnswer] : []),
      ].join(", ")
    : customAnswer;
  const { summary, risk, parameters, description, tooLong } = summarizeApproval(
    payload.request.args,
    payload.request.riskLevel,
    payload.request.toolName,
    payload.request.description,
  );
  return (
    <div className="approval" hidden={hidden}>
      <div className="approval-title">
        {isAskUser
          ? translate("agentQuestion")
          : translate("toolApproval", { tool: approvalToolName(payload.request) })}
        {!isAskUser ? <em> · {risk}</em> : null}
      </div>
      {description ? <div className="approval-desc">{description}</div> : null}
      {countdown !== undefined ? (
        <span className="muted approval-countdown">
          <span role="timer">{autoResolveText(countdown - now, recommended, translate)}</span>
          <button className="library-button" disabled={locked} onClick={keepWaiting}>
            {translate("waitIndefinitely")}
          </button>
        </span>
      ) : deadline !== undefined ? (
        <span className="muted">
          {expired
            ? translate(isAskUser ? "approvalExpiredQuestion" : "approvalExpiredAction")
            : translate(isAskUser ? "approvalTimeoutSkip" : "approvalTimeoutDeny", {
                time: formatRemaining(deadline - now),
              })}
        </span>
      ) : null}
      {!isAskUser ? (
        <>
          <div className="approval-summary">{summary}</div>
          {tooLong ? (
            <p role="alert">{translate("approvalTooLong")}</p>
          ) : (
            <pre tabIndex={0} className="approval-args" aria-label={translate("rawArguments")}>
              {parameters}
            </pre>
          )}
        </>
      ) : null}
      {isAskUser ? (
        <>
          {payload.request.args.asynchronous === true ? (
            <span className="muted">{translate("questionDoesNotPause")}</span>
          ) : null}
          {choices.length ? (
            <div className="approval-options" role="group" aria-label={translate("answerOptions")}>
              {choices.map((choice, index) =>
                multiSelect ? (
                  <label className="approval-option" key={`${choice.label}:${index}`}>
                    <input
                      type="checkbox"
                      checked={selected.includes(index)}
                      disabled={locked}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setSelected((current) =>
                          checked
                            ? [...current, index]
                            : current.filter((value) => value !== index),
                        );
                      }}
                    />
                    <span>
                      <span>
                        {choice.label}
                        {recommendedLabels.includes(choice.label) ? translate("recommended") : ""}
                      </span>
                      {choice.description ? (
                        <span className="approval-option-description">{choice.description}</span>
                      ) : null}
                    </span>
                  </label>
                ) : (
                  <button
                    className="approval-option"
                    key={`${choice.label}:${index}`}
                    disabled={locked}
                    onClick={() => onDecide(payload, true, choice.label)}
                  >
                    <span>
                      {choice.label}
                      {recommendedLabels.includes(choice.label) ? translate("recommended") : ""}
                    </span>
                    {choice.description ? (
                      <span className="approval-option-description">{choice.description}</span>
                    ) : null}
                  </button>
                ),
              )}
            </div>
          ) : null}
          {!optionsOnly ? (
            <textarea
              className="approval-answer"
              aria-label={translate("customAnswer")}
              value={answer}
              placeholder={translate("answerPlaceholder")}
              onChange={(e) => {
                keepWaiting();
                setAnswer(e.target.value);
              }}
              onKeyDown={(e) => {
                // Same as Desktop: Enter answers, Shift+Enter or an IME confirm doesn't.
                const narrow = window.matchMedia?.("(max-width: 760px)").matches ?? false;
                if (!submitsOnEnter(e, narrow)) return;
                e.preventDefault();
                if (!locked && submittedAnswer) onDecide(payload, true, submittedAnswer);
              }}
            />
          ) : null}
        </>
      ) : null}
      {busy ? (
        <span className="muted" role="status">
          {translate("approvalInFlight")}
        </span>
      ) : null}
      <div className="approval-actions">
        {!isAskUser || !optionsOnly || multiSelect ? (
          <button
            className="send"
            disabled={locked || (isAskUser ? !submittedAnswer : tooLong)}
            onClick={() => onDecide(payload, true, isAskUser ? submittedAnswer : undefined)}
          >
            {isAskUser ? translate("answer") : translate("allow")}
          </button>
        ) : null}
        <button className="stop" disabled={locked} onClick={() => onDecide(payload, false)}>
          {skippable ? translate("skip") : translate("deny")}
        </button>
      </div>
    </div>
  );
}
