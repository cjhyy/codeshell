import React from "react";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import type { WorkbenchController } from "./workbench-types.js";
import type { useTranscriptWindow } from "./useTranscriptWindow.js";
import { OutputHistoryRecoveryExit } from "../src/components/OutputHistoryRecovery.js";
import { MessageContent } from "./MessageContent.js";
import { SubagentRowButton } from "./SubagentView.js";
import { AnswerContent } from "./AnswerContent.js";
import { BrowserActivity } from "./BrowserActivity.js";
import { ProcessActivity } from "./ProcessActivity.js";
import { projectProcessActivity } from "./processActivityProjection.js";
import { isInvisibleAssistant } from "./toolDisplayRecords.js";
import { ToolActivity } from "./ToolActivity.js";
import { ExpandedHistoryText } from "./ExpandedHistoryText.js";
import { SessionLoadingState } from "./SessionLoadingState.js";
import { StudioLandscape } from "./SiteLandscape.js";
import { WorkspaceLandscape } from "./WorkspaceLandscape.js";
import { WebsiteSetupSteps } from "./WebsiteSetupSteps.js";
import { HubSessionTranscript } from "./HubSessionTranscript.js";
import type { HubSessionRow } from "./hub-session/rows.js";
import type { ChatItem } from "../src/lib/streamReducer.js";

export function WorkbenchTranscript({
  controller,
  transcript,
  web,
  empty,
  startNewSession,
  openMessageFile,
  approvalAnchor,
}: {
  controller: WorkbenchController;
  /** Rows of `chat.items`, or of `hubSessionRows(controller.sessionFeed)` when present. */
  transcript: ReturnType<typeof useTranscriptWindow<ChatItem | HubSessionRow>>;
  web: boolean;
  empty: boolean;
  startNewSession: () => void;
  openMessageFile: (path: string) => void;
  approvalAnchor: React.Ref<HTMLDivElement>;
}) {
  const { translate } = useWorkbenchLanguage();
  const { activeId, chat, running, workspaceApi: hub, sessionFeed: feed } = controller;
  // A v3 feed is the only history of its conversation; legacy rows stay unused.
  const legacyItems = feed ? [] : (transcript.items as ChatItem[]);
  const older = feed
    ? {
        load: feed.loadOlder,
        has: feed.hasOlder,
        loading: feed.loadingOlder,
        error: feed.olderError,
      }
    : {
        load: controller.loadEarlierHistory,
        has: controller.historyHasEarlier,
        loading: controller.historyLoadingEarlier,
        error: controller.historyEarlierError,
      };
  return (
    <>
      <OutputHistoryRecoveryExit.Provider value={startNewSession}>
        {controller.chatControls}
      </OutputHistoryRecoveryExit.Provider>
      {controller.loading ? (
        <SessionLoadingState
          label={controller.loadingLabel}
          progress={controller.loadingProgress}
          retained={!empty}
          failed={controller.loadingFailed}
        />
      ) : null}
      {controller.subagentEntry}
      {chat.goal ? (
        <div className="banner goal">
          <span>{chat.goal}</span>
          {controller.goalActions}
        </div>
      ) : null}
      {transcript.hidden > 0 ? (
        <button className="library-button" onClick={transcript.showEarlier}>
          {translate("showEarlierMessages", { count: transcript.hidden })}
        </button>
      ) : null}
      {!transcript.hidden && older.load && (older.has || older.error) ? (
        <div className="message-earlier-history">
          <button
            type="button"
            className="library-button"
            disabled={older.loading || controller.loading}
            onClick={() => {
              const cancel = transcript.prepareEarlierPage();
              void older.load!().catch(cancel);
            }}
          >
            {older.loading
              ? translate("loadingEarlierHistory")
              : older.error
                ? translate("retryEarlierHistory")
                : translate("loadEarlierHistory")}
          </button>
          {older.error && <p role="alert">{older.error}</p>}
        </div>
      ) : null}
      {feed && (
        <HubSessionTranscript
          bot={controller.bots?.current}
          feed={feed}
          rows={transcript.items as HubSessionRow[]}
          scope={`${controller.workspaceKey}:${activeId}`}
          web={web}
          onOpenFile={hub ? openMessageFile : undefined}
        />
      )}
      {projectProcessActivity(legacyItems, {
        running,
        partial: transcript.hidden > 0 || !!controller.historyHasEarlier,
      }).map((item) => {
        switch (item.kind) {
          case "user":
            return (
              <div key={item.id} className="msg user" data-turn={item.id}>
                <ExpandedHistoryText
                  key={`${controller.workspaceKey}:${activeId}:${item.id}`}
                  text={item.text}
                  reference={item.textDetailRef}
                  scope={`${controller.workspaceKey}:${activeId}`}
                  load={controller.loadHistoryDetail}
                  reload={controller.reloadHistory}
                >
                  {(text) => <span>{text}</span>}
                </ExpandedHistoryText>
                {item.attachments?.map(({ path, name }, index) =>
                  hub && path ? (
                    <button
                      className="attachment attachment-open"
                      key={index}
                      onClick={() => openMessageFile(path)}
                    >
                      📎 {name}
                    </button>
                  ) : (
                    <span className="attachment" key={index}>
                      📎 {name}
                    </span>
                  ),
                )}
              </div>
            );
          case "answer":
            return (
              <div
                key={`${controller.workspaceKey}:${activeId}:${item.id}`}
                className="msg assistant"
              >
                {web && (
                  <div aria-hidden="true" className="web-author">
                    <span>
                      <WorkbenchIcon name="brand" />
                    </span>
                    CodeShell
                  </div>
                )}
                <AnswerContent
                  items={item.items}
                  partial={item.partial}
                  pending={item.pending}
                  detailScope={`${controller.workspaceKey}:${activeId}`}
                  loadHistoryDetail={controller.loadHistoryDetail}
                  reloadHistory={controller.reloadHistory}
                  onOpenFile={hub ? openMessageFile : undefined}
                />
              </div>
            );
          case "browser-activity":
            return (
              <div key={item.id} className="msg tool">
                <BrowserActivity
                  loadPage={controller.loadBrowserActivity}
                  group={item}
                  detailScope={`${controller.workspaceKey}:${activeId}`}
                  running={running}
                  loadHistoryDetail={controller.loadHistoryDetail}
                  reloadHistory={controller.reloadHistory}
                />
              </div>
            );
          case "process":
            return (
              <div key={`${controller.workspaceKey}:${activeId}:${item.id}`} className="msg tool">
                <ProcessActivity
                  group={item}
                  detailScope={`${controller.workspaceKey}:${activeId}`}
                  loadHistoryDetail={controller.loadHistoryDetail}
                  reloadHistory={controller.reloadHistory}
                  onOpenFile={hub ? openMessageFile : undefined}
                />
              </div>
            );
          case "assistant":
            if (isInvisibleAssistant(item)) return null;
            return (
              <div key={item.id} className="msg assistant">
                <MessageContent
                  key={`${controller.workspaceKey}:${activeId}:${item.id}`}
                  text={item.text}
                  reasoning={item.reasoning}
                  reasoningDetailRef={item.reasoningDetailRef}
                  textDetailRef={item.textDetailRef}
                  detailScope={`${controller.workspaceKey}:${activeId}`}
                  loadHistoryDetail={controller.loadHistoryDetail}
                  reloadHistory={controller.reloadHistory}
                  streaming={!item.done}
                  showCopy={false}
                  onOpenFile={hub ? openMessageFile : undefined}
                />
              </div>
            );
          case "tool":
            return (
              <div
                key={JSON.stringify([
                  controller.workspaceKey,
                  activeId,
                  "tool",
                  item.agentId ?? null,
                  item.id,
                ])}
                className={`msg tool${item.error ? " tool-error" : ""}`}
              >
                <ToolActivity
                  items={[item]}
                  running={running}
                  detailScope={`${controller.workspaceKey}:${activeId}`}
                  loadHistoryDetail={controller.loadHistoryDetail}
                  reloadHistory={controller.reloadHistory}
                />
              </div>
            );
          case "subagent":
            return <SubagentRowButton key={item.id} item={item} onOpen={controller.openSubagent} />;
          case "system":
            return (
              <div key={item.id} className="msg info">
                {item.text}
              </div>
            );
          case "system_error":
            return (
              <div key={item.id} className="msg error">
                {item.text}
              </div>
            );
          default:
            return null;
        }
      })}
      <div ref={approvalAnchor} className="approval-anchor">
        {controller.approvalContent}
      </div>
    </>
  );
}

export function WorkbenchWelcome({
  workspaceName,
  web,
  plainChat,
  websiteProject,
  computerName,
  needsWebsiteModel,
  hasTextModel,
  onConfigure,
}: {
  workspaceName: string;
  web: boolean;
  plainChat: boolean;
  websiteProject: boolean;
  computerName?: string;
  needsWebsiteModel: boolean;
  hasTextModel: boolean;
  onConfigure: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  return needsWebsiteModel ? (
    <div className="empty-chat website-model-setup">
      <WebsiteSetupSteps current={3} />
      <span className="welcome-workspace">
        <WorkbenchIcon name="folder" />
        {workspaceName}
      </span>
      <h1>{hasTextModel ? translate("chooseDefaultModel") : translate("connectModel")}</h1>
      <p>{hasTextModel ? translate("existingModelHelp") : translate("firstModelHelp")}</p>
      <button className="library-button primary" onClick={onConfigure}>
        {translate("configureFirstModel")} <span aria-hidden="true">→</span>
      </button>
      <small>{translate("draftKeeps")}</small>
    </div>
  ) : plainChat || websiteProject ? (
    <div className="cloud-greeting">
      <StudioLandscape mobileHost={!!computerName} />
      <h1>{translate("welcome")}</h1>
      {computerName && (
        <p className="cloud-project-name">
          <WorkbenchIcon name="computer" /> <span>{computerName}</span>
        </p>
      )}
      {websiteProject && (
        <p className="cloud-project-name">
          <WorkbenchIcon name="folder" /> <span>{workspaceName}</span>
        </p>
      )}
    </div>
  ) : web ? (
    <div className="web-greeting">
      <WorkspaceLandscape />
      <h1>{translate("welcome")}</h1>
      <p>{workspaceName}</p>
    </div>
  ) : (
    <div className="empty-chat">
      <span className="welcome-mark">
        <WorkbenchIcon name="brand" />
      </span>
      <h1>{translate("welcome")}</h1>
      <p>{translate("welcomeHelp")}</p>
      <span className="welcome-workspace">
        <WorkbenchIcon name="folder" />
        {workspaceName}
      </span>
    </div>
  );
}
