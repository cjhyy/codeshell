import { useWorkbenchLanguage } from "./workbench-i18n.js";
import React from "react";
import type { SessionSummary } from "./protocol.js";

export function PanelSessionBar({
  sessionId,
  sessionTitle,
  sessions,
  workspaceCwd,
  disabled,
  pending,
  error,
  canSelect,
  dock,
  onSelect,
  onNew,
  onOpen,
}: {
  sessionId?: string;
  sessionTitle: string;
  sessions: SessionSummary[];
  workspaceCwd: string | null;
  disabled: boolean;
  pending: string;
  error: string;
  canSelect: boolean;
  dock?: { available: boolean; docked: boolean; toggle: () => void };
  onSelect: (id: string) => void;
  onNew?: () => void;
  onOpen?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const linked = sessions.find((item) => item.sessionId === sessionId);
  const title =
    linked?.customTitle ||
    linked?.title ||
    linked?.preview ||
    (sessionId ? sessionTitle : translate("noLinkedConversation"));
  const choices = sessions.filter((item) => !workspaceCwd || item.cwd === workspaceCwd);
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
            {sessionId && !choices.some((item) => item.sessionId === sessionId) ? (
              <option value={sessionId}>{title}</option>
            ) : null}
            {choices.map((item) => (
              <option key={item.sessionId} value={item.sessionId}>
                {item.customTitle || item.title || item.preview || item.sessionId.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <div className="panel-session-actions">
          {dock?.available && (
            <button type="button" onClick={dock.toggle}>
              {translate(dock.docked ? "expandPanel" : "dockPanel")}
            </button>
          )}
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
