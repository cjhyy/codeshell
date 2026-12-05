import { useWorkbenchLanguage } from "./workbench-i18n.js";
import React from "react";
import type { SessionSummary } from "./protocol.js";

export function PanelSessionBar({
  sessionId,
  title,
  sessions,
  disabled,
  pending,
  error,
  canSelect,
  onSelect,
  onNew,
  onOpen,
}: {
  sessionId?: string;
  title: string;
  sessions: SessionSummary[];
  disabled: boolean;
  pending: string;
  error: string;
  canSelect: boolean;
  onSelect: (id: string) => void;
  onNew?: () => void;
  onOpen?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return (
    <div className="panel-session-context">
      <div className="panel-session-controls">
        <label className="panel-session-choice">
          <span>{translate("linkedConversation")}</span>
          <select
            aria-label={translate("linkedConversation")}
            title={title}
            value={sessionId ?? ""}
            disabled={disabled || !canSelect}
            onChange={(event) => onSelect(event.target.value)}
          >
            <option value="">{translate("noLinkedConversation")}</option>
            {sessionId && !sessions.some((item) => item.sessionId === sessionId) ? (
              <option value={sessionId}>{title}</option>
            ) : null}
            {sessions.map((item) => (
              <option key={item.sessionId} value={item.sessionId}>
                {item.customTitle || item.title || item.preview || item.sessionId.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <div className="panel-session-actions">
          {onNew ? (
            <button type="button" disabled={disabled} onClick={onNew}>
              {translate("createConversation")}
            </button>
          ) : null}
          {onOpen ? (
            <button type="button" disabled={disabled} onClick={onOpen}>
              {sessionId ? translate("openConversation") : translate("goToConversation")}
            </button>
          ) : null}
        </div>
      </div>
      {pending ? <p role="status">{pending}</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
