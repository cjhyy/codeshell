import React from "react";
import { chatMentions } from "../src/lib/botChats.js";
import { getApiProject } from "./api-context.js";
import { BotMentionButton } from "./BotWorkspace.js";
import { MessageCopyButton } from "./MessageContent.js";
import { ComposerInput } from "./ComposerInput.js";
import {
  submitsOnEnter,
  type useComposerFileTransfer,
  type useComposerHistory,
} from "./composer-input.js";
import { connectionModelLabel } from "./configuration.js";
import { isCompactInvocation } from "./useSessionCompaction.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import type { WorkbenchController } from "./workbench-types.js";

/** Keep the textarea mounted when switching between Session and Bot. */
export function WorkbenchComposer({
  controller,
  websiteConversation,
  sharedHistory,
  narrow,
  composerHistory,
  fileTransfer,
  textareaRef,
  approvals,
  blockingApprovals,
  attachments,
  openModels,
  resume,
}: {
  controller: WorkbenchController;
  websiteConversation: boolean;
  sharedHistory: boolean;
  narrow: boolean;
  composerHistory: ReturnType<typeof useComposerHistory>;
  fileTransfer: ReturnType<typeof useComposerFileTransfer>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  approvals: WorkbenchController["approvals"];
  blockingApprovals: WorkbenchController["approvals"];
  attachments: boolean;
  openModels(): void;
  resume(): void;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const {
    activeId,
    workspaceCwd,
    workspaceApi: hub,
    bots,
    configuration,
    draft,
    files,
    uploading,
    connection,
    running,
  } = controller;
  const botMode = !!bots?.enabled;
  const botChat = botMode && bots.current;
  const fileInput = React.useRef<HTMLInputElement>(null);
  const cameraInput = React.useRef<HTMLInputElement>(null);
  const defaultConnection = configuration?.connections.find(
    (item) => item.id === configuration.defaults.text,
  );
  const send = (guideRunId?: string) => {
    if (sendBlocked || (botMode && !botChat)) return;
    if (!botMode && controller.compaction && isCompactInvocation(draft)) {
      controller.compaction.submit();
      composerHistory.reset();
      return;
    }
    if (
      queueing
        ? controller.send({ queue: true, ...(guideRunId && { guideRunId }) })
        : controller.send()
    ) {
      composerHistory.reset();
      resume();
    }
  };
  const stop = controller.stop;
  // A busy conversation, or one with pending turns, accepts new turns only
  // through the Host FIFO; they never jump ahead of earlier queued turns.
  const queuedCount =
    controller.turnQueue?.state?.entries.filter(
      (e) => !controller.turnQueue?.move || e.status !== "failed",
    ).length ?? 0;
  const queueing = Boolean(controller.turnQueue?.canQueue) && (running || queuedCount > 0);
  const guideRunId = controller.turnQueue?.guideRunId;
  const mentions =
    botChat && !bots.blocked ? chatMentions(botChat, draft, bots.unavailable) : undefined;
  const mentionIssue = mentions?.ambiguous || mentions?.missing;
  const sendBlocked =
    !!mentionIssue ||
    !!bots?.blocked ||
    connection !== "open" ||
    controller.loading ||
    uploading ||
    controller.uncertain ||
    !!controller.sendBlockedReason ||
    !!controller.compaction?.pending ||
    controller.readOnly;
  const draftEmpty = !draft.trim() && !files.length;
  const sendDisabled = sendBlocked || draftEmpty;
  // "Nothing typed yet" must not look like "this conversation is locked".
  const sendIdle = !sendBlocked && draftEmpty ? true : undefined;
  return (
    <>
      {mentionIssue && (
        <div className="bc-note" role="status">
          {mentions?.ambiguous
            ? language === "en"
              ? "This name matches multiple members. Choose a person with @."
              : "有成员重名，请点 @ 选择具体成员。"
            : language === "en"
              ? "A mentioned member is unavailable. Edit the mention before sending."
              : "点名的成员不可用，请先修改消息中的点名。"}
        </div>
      )}
      {bots?.draftIssue && (
        <div className="bc-recover">
          <span role="status">
            {bots.draftIssue === "retry"
              ? language === "en"
                ? "Couldn’t check recipients"
                : "暂时无法确认收件人"
              : bots.draft?.start.kind === "direct"
                ? language === "en"
                  ? "Contact unavailable"
                  : "联系人暂不可用"
                : language === "en"
                  ? "Group or workflow changed"
                  : "成员或团队配置已变化"}
          </span>
          <div>
            {draft.trim() && (
              <MessageCopyButton
                key={activeId}
                text={draft}
                label={language === "en" ? "Copy draft" : "复制草稿"}
              />
            )}
            <button className="bc-recheck" onClick={bots.refresh}>
              {language === "en" ? "Refresh" : "刷新"}
            </button>
          </div>
        </div>
      )}
      {botChat && bots?.legacyGroup && (
        <button className="bc-note" onClick={bots.refresh}>
          {language === "en"
            ? "Group unavailable. Refresh or use Session."
            : "暂时无法确认群成员，点此刷新或切回 Session。"}
        </button>
      )}
      <footer className={`composer${fileTransfer.dragging ? " composer-dragging" : ""}`}>
        {files.length || (uploading && controller.host === "hub") ? (
          <div className="attachments" aria-live="polite">
            {files.map((file) => (
              <span className="attachment" key={file.id}>
                <WorkbenchIcon name="attachment" />
                {file.name}
                <button
                  className="ghost"
                  aria-label={translate("removeFile", { name: file.name })}
                  onClick={() => {
                    controller.removeFile(file.id);
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            {uploading && controller.host === "hub" ? <span>{translate("uploading")}</span> : null}
          </div>
        ) : null}
        <ComposerInput
          members={mentions}
          inputRef={textareaRef}
          scope={JSON.stringify([controller.workspaceKey, activeId])}
          skills={
            !botMode && hub && workspaceCwd && configuration?.workspace.path === workspaceCwd
              ? configuration.skills
              : undefined
          }
          workspace={
            !botMode && hub && workspaceCwd && configuration?.workspace.path === workspaceCwd
              ? { workspace: workspaceCwd, projectId: getApiProject() }
              : undefined
          }
          compact={!botMode && controller.compaction?.available && !files.length}
          onComplete={(next) => {
            composerHistory.reset();
            controller.setDraft(next);
          }}
          aria-label={translate("taskInput")}
          value={draft}
          disabled={controller.readOnly}
          rows={narrow || botMode ? 1 : 2}
          placeholder={
            botChat && botChat.leadOnly
              ? language === "en"
                ? "Message the lead"
                : "发消息给团长"
              : botMode
                ? language === "en"
                  ? "Message"
                  : "输入消息"
                : queueing
                  ? translate("queueWhileRunning")
                  : websiteConversation
                    ? translate("chatPlaceholder")
                    : translate("taskPlaceholder")
          }
          onChange={(event) => {
            composerHistory.reset();
            controller.setDraft(event.target.value);
          }}
          onPaste={fileTransfer.onPaste}
          onKeyDown={(event) => {
            composerHistory.onKeyDown(event);
            if (submitsOnEnter(event, window.matchMedia("(max-width: 760px)").matches)) {
              event.preventDefault();
              send();
            }
          }}
        />
        <div
          className={
            botMode
              ? "composer-toolbar"
              : `composer-toolbar${controller.modelSelector ? " with-model-selector" : ""}${controller.composerControls ? " with-composer-controls" : ""}`
          }
        >
          {mentions && bots && (
            <BotMentionButton
              key={activeId}
              bots={bots}
              choice={mentions}
              change={(text) => {
                composerHistory.reset();
                controller.setDraft(text);
                requestAnimationFrame(() => textareaRef.current?.focus());
              }}
            />
          )}
          {!botMode && controller.composerControls ? (
            <div className="composer-controls">{controller.composerControls}</div>
          ) : null}
          {attachments ? (
            <>
              <input
                hidden
                multiple
                type="file"
                accept={controller.attachmentAccept}
                ref={fileInput}
                onChange={(event) => {
                  const input = event.currentTarget;
                  void Promise.resolve(controller.addFiles(input.files)).finally(() => {
                    input.value = "";
                  });
                }}
              />
              <button
                className="icon-button attach-button"
                aria-label={translate("addAttachment")}
                title={translate("addAttachment")}
                disabled={controller.uploadBusy || connection !== "open" || controller.readOnly}
                onClick={() => fileInput.current?.click()}
              >
                <WorkbenchIcon
                  name={botMode || websiteConversation || sharedHistory ? "attachment" : "plus"}
                />
              </button>
              {controller.cameraAttachments ? (
                <>
                  <input
                    hidden
                    type="file"
                    accept="image/*"
                    capture="environment"
                    ref={cameraInput}
                    onChange={(event) => {
                      const input = event.currentTarget;
                      void Promise.resolve(controller.addFiles(input.files)).finally(() => {
                        input.value = "";
                      });
                    }}
                  />
                  <button
                    className="icon-button attach-button"
                    aria-label={translate("takePhoto")}
                    title={translate("takePhoto")}
                    disabled={controller.uploadBusy || connection !== "open" || controller.readOnly}
                    onClick={() => cameraInput.current?.click()}
                  >
                    <WorkbenchIcon name="camera" />
                  </button>
                </>
              ) : null}
              {/* A runtime picker is the model control; a second button that
              leaves the conversation for settings would only compete with it. */}
              {!hub || botMode
                ? null
                : (controller.modelSelector ?? (
                    <button
                      className="model-button model-settings-button"
                      aria-label={translate("modelSettings")}
                      title={translate("openModelSettings")}
                      onClick={() => openModels()}
                    >
                      <span>
                        {defaultConnection
                          ? connectionModelLabel(configuration, defaultConnection)
                          : translate("configureModel")}
                      </span>
                      <WorkbenchIcon name="chevron" />
                    </button>
                  ))}
            </>
          ) : null}
          <span
            className="composer-run-status"
            role="status"
            data-state={
              bots?.awaiting
                ? undefined
                : blockingApprovals.length
                  ? "waiting"
                  : running
                    ? "running"
                    : undefined
            }
          >
            {bots?.awaiting
              ? ""
              : controller.sendBlockedReason ||
                (controller.uncertain
                  ? translate("checkingDelivery")
                  : uploading
                    ? controller.host === "desktop"
                      ? translate("sending")
                      : translate("uploadingAttachments")
                    : blockingApprovals.length
                      ? queuedCount
                        ? translate("awaitingApprovalQueued", { count: queuedCount })
                        : translate("awaitingApproval")
                      : running
                        ? queuedCount
                          ? translate("processingQueued", { count: queuedCount })
                          : queueing
                            ? translate("processingCanQueue")
                            : translate("processing")
                        : approvals.length
                          ? translate("questionsLater")
                          : "")}
          </span>
          {controller.compaction?.message && (
            <span role="status">{controller.compaction.message}</span>
          )}
          <span className="composer-submit-group">
            {!botMode &&
              queueing &&
              running &&
              guideRunId &&
              !blockingApprovals.length &&
              !sendDisabled &&
              !isCompactInvocation(draft) && (
                <button
                  type="button"
                  className="turn-queue-action primary"
                  title={translate("guideHelp")}
                  onClick={() => send(guideRunId)}
                >
                  {translate("guideTurn")}
                </button>
              )}
            {queueing ? (
              <button
                className="send queue composer-submit"
                aria-label={translate("addToQueue")}
                title={translate("addToQueueHelp")}
                onClick={() => send()}
                disabled={sendDisabled}
              >
                <WorkbenchIcon name="queue" />
              </button>
            ) : null}
            {running ? (
              <button
                className="stop composer-submit"
                aria-label={translate("stop")}
                title={queuedCount ? translate("stopKeepsQueue") : translate("stop")}
                onClick={stop}
                disabled={connection !== "open"}
              >
                <WorkbenchIcon name="stop" />
              </button>
            ) : queueing ? null : (
              <button
                className="send composer-submit"
                aria-label={translate("send")}
                title={translate("send")}
                onClick={() => send()}
                disabled={sendDisabled}
                data-idle={sendIdle}
              >
                <WorkbenchIcon name="send" />
              </button>
            )}
          </span>
        </div>
      </footer>
    </>
  );
}
