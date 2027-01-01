import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import { composerModelPolicy } from "./chat/composerModelPolicy";
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Archive,
  CornerDownRight,
  Paperclip,
  Mic,
  Loader2,
  ArrowUp,
  FileText,
  Square,
  Plug,
  X,
} from "lucide-react";
import type { ContextPackageCreatedHandler } from "./contextSelection";
import type { ActiveGoal } from "./types";
import { loadHistory, pushHistory } from "./promptHistory";
import { PermissionPill, type PermissionMode } from "./chat/PermissionPill";
import { RunPermissionProfileButton } from "./chat/RunPermissionProfileButton";
import { GoalToggle } from "./chat/GoalToggle";
import { GoalBar } from "./chat/GoalBar";
import type { GoalActivity } from "./messages/session/background";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { goalQuestionOf } from "./goalClock";
import { ModelPill, type ModelOption } from "./chat/ModelPill";
import { WorkspaceRuntimeVersionControls } from "./chat/WorkspaceRuntimeVersionControls";
import { Lightbox, type LightboxItem } from "./chat/Lightbox";
import { useHistoryAttachment } from "./messages/session/useHistoryAttachment";
import { QueuedInputCard, type QueuedInputPreview } from "./chat/QueuedInputCard";
import { ContextRing } from "./chat/ContextRing";
import { ProjectPicker } from "./chat/ProjectPicker";
import { WelcomeSuggestions } from "./chat/WelcomeSuggestions";
import { BranchPicker } from "./chat/BranchPicker";
import { useComposerCaretRestore } from "./chat/useComposerCaretRestore";
import { AskUserMessageView } from "./messages/AskUserMessageView";
import { ApprovalCard } from "./approvals/ApprovalCard";
import { BrowserTakeoverCard } from "./tool-cards/BrowserTakeoverCard";
import type { PendingBrowserTakeover } from "../shared/pending-notices";
import type { ApproveChoice, ApprovePathScope } from "./approvals/approvalDecision";
import type { AskUserAnswerHandler, AskUserMessage } from "./types";
import type { TrackedProject } from "./projects";
import type {
  ApprovalRequestEnvelope,
  InputAttachmentMeta,
  PluginCommandDescriptor,
  RendererConfigurationTarget,
} from "../preload/types";
import {
  detectSlashCommand,
  toRunAttachments,
  referenceFromFileHit,
  referenceFromAbsPath,
  appendReference,
} from "./chat/composerReferences";
import {
  ATTACHMENT_LIMITS,
  buildAttachments,
  buildPathAttachment,
  encodeAttachmentsForWire,
  inlineImagePreview,
  filesFromClipboard,
  CODESHELL_PATH_DND_MIME,
  sha256FromDataUrl,
  type ImageAttachment,
} from "./chat/attachments";
import {
  buildMessageWithLocalFilePaths,
  localFileBasename,
  normalizeLocalFilePaths,
  pathForRendererFile,
} from "./chat/localFilePaths";
import { compressBatch, type ImageDetail } from "./chat/compress";
import { emptyComposerMetadata, type ComposerMetadata } from "./chat/composerMetadata";
import { MentionPopover, type MentionItem } from "./chat/MentionPopover";
import {
  bindMentionReference,
  currentMentionReferences,
  reconcileMentionReferences,
} from "./chat/mentionReferences";
import { ComposerSuggestions, suggestionOptionId } from "./chat/ComposerSuggestions";
import { detectMention } from "./chat/mention";
import {
  buildLoopCommandPrompt,
  completedSlashCommandDraft,
  filterSlashCommandItems,
  parseLoopSlashInvocation,
  parsePluginSlashInvocation,
  toPluginSlashCommandItems,
  type SlashCommandItem,
} from "./chat/pluginSlashCommands";
import { classifyPath } from "./tool-cards/attachments";
import { formatBytes, cn } from "@/lib/utils";
import { useToast } from "./ui/ToastProvider";
import { encodeAnchorsForWire, type Anchor } from "./chat/anchors";
import { pageAttribution } from "./browser/markerEcho";
import { useT } from "./i18n/I18nProvider";
import { BotChatContext } from "./digital-humans/botChatContext";
import { useTeamChat } from "./digital-humans/teamChat";
import { insertTeamText } from "./digital-humans/teamPresentation";
import { TeamRecipients } from "./digital-humans/TeamRecipients";
import { previewTeamRecipients } from "./digital-humans/teamMentions";
import { TeamMentionPicker } from "./digital-humans/TeamMentionPicker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { MarkdownRootStatus } from "./Markdown";
import { ChatLinkResources, type ChatLinkReadHandler } from "./chat/ChatLinkResources";
import {
  chatLinkReadOutcome,
  chatLinkRequiredMcpRequest,
  composerLinkResources,
  type ChatLinkResourceIntent,
  type LinkEvidence,
} from "./chat/linkResourceIntents";
import { isDraftBucket } from "./transcripts";

export interface AttachmentSelection {
  isCurrent: () => boolean;
  prepare: () => { cwd: string; sessionId: string } | null;
  /**
   * Like prepare, but an existing Session whose workspace lookup is still
   * settling is awaited (bounded) instead of failing immediately.
   */
  prepareWhenReady?: () => Promise<{
    cwd: string;
    sessionId: string;
  } | null>;
  updateAttachments: React.Dispatch<React.SetStateAction<ImageAttachment[]>>;
  appendImages: (
    images: ImageAttachment[],
    overflowMessage: string,
    validationMessages: string[],
  ) => void;
  updateMetadata?: React.Dispatch<React.SetStateAction<ComposerMetadata>>;
}

const NO_LINK_EVIDENCE: readonly LinkEvidence[] = [];

interface Props {
  /** Quick chats reuse the normal composer but omit durable-session controls. */
  variant?: "main" | "quickChat" | "pet";
  /** Remote runtimes use the same chat while local-only capabilities fail closed. */
  localRuntime?: boolean;
  composerDisabled?: boolean;
  recoveryPending?: boolean;
  writerNotice?: React.ReactNode;
  outputHistoryRecovery?: React.ReactNode;
  deliveryEpoch?: number;
  remoteFiles?: Array<{ id: string; name: string; size: number }>;
  onSelectRemoteFiles?: (files: File[]) => Promise<void>;
  onRemoveRemoteFile?: (id: string) => void;
  sessionFeed?: (
    sendEpoch: number,
    trailing: React.ReactNode,
    actions: import("./messages/session/SessionMessages").SessionMessageActions,
  ) => React.ReactNode;
  /** Only live question controls. All conversation rows belong to sessionFeed. */
  messages: readonly AskUserMessage[];
  linkEvidence?: readonly LinkEvidence[];
  /** Engine session id — lets the Files-Changed card do turn-level undo/redo. */
  engineSessionId?: string | null;
  onContextPackageCreated?: ContextPackageCreatedHandler;
  onSummarizeToNewSession?: () => void;
  handoffCharLimit?: number;
  contextSelectionRequest?: number;
  sendBucket?: string;
  /** Retain the operation ID of a draft restored before delivery. */
  draftClientMessageId?: string;
  /** Explicit file-read clicks are checked against the owner's live active-session ref. */
  onReadLinkResource?: ChatLinkReadHandler;
  /** Resolves and, for a draft, materializes the live target before registering a submit. */
  onPrepareLinkSubmission?: () => { bucket: string; cwd: string } | null;
  onSend: (
    text: string,
    opts?: {
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      displayText?: string;
      suppressGoal?: boolean;
      continueGoal?: boolean;
      goalReplyKey?: string;
    },
  ) => false | void | Promise<void>;
  onQueueInput?: (
    text: string,
    opts?: {
      goalReplyKey?: string;
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      displayText?: string;
      suppressGoal?: boolean;
    },
  ) => void;
  onForceSend?: (
    text: string,
    opts?: {
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      displayText?: string;
      suppressGoal?: boolean;
    },
  ) => void;
  onCompactCommand?: () => void;
  onStop: () => void;
  busy: boolean;
  compacting?: boolean;
  /** Automatic summaries leave the running turn in control of follow-ups. */
  autoCompacting?: boolean;
  pendingGoalAnswer?: { goalReplyKey?: string; text: string };
  onCancelGoalAnswer?: () => void;
  queuedInputCount?: number;
  queuedInputItems?: readonly (string | QueuedInputPreview)[];
  onClearQueuedInput?: () => void;
  onRemoveQueuedInput?: (index: number) => void;
  onResendQueuedInput?: (index: number) => void;
  /** Interrupt the current turn and send the ENTIRE queue at once (merged).
   *  Replaces the old per-item promote — the user wants everything they queued
   *  to land in the next turn, not one message per turn. */
  onGuideQueuedInput?: () => void;
  activeProjectId: string | null;
  onAskUserAnswer?: AskUserAnswerHandler;
  /** Keep a question open on a non-local runtime; defaults to the local worker. */
  onKeepWaitingQuestion?: (question: AskUserMessage) => Promise<void>;
  /** Extend the running goal (TODO 3.1). opts target the nearest ceiling. */
  onExtendGoal?: (opts: {
    addTurns?: number;
    addStopBlocks?: number;
    addTokenBudget?: number;
    addTimeBudgetMs?: number;
  }) => void;
  /** Attach an image to the composer by absolute path (file-panel drag — TODO 2.1). */
  onAttachImagePath?: (absPath: string) => void;
  /** Ensure the current draft has a cwd/sessionId suitable for attachment staging. */
  onPrepareAttachmentSession?: () => {
    cwd: string;
    sessionId: string;
    /** Ephemeral side-chat generation; main validates it before/after disk IO. */
  } | null;
  /** Captures the main composer's live owner before any file read or compression. */
  onBeginAttachmentSelection?: () => AttachmentSelection | null;
  /** Provider-agnostic image clarity; drives renderer-side downscale before send. */
  imageDetail?: ImageDetail;
  pendingApproval?: ApprovalRequestEnvelope | null;
  browserTakeovers?: readonly PendingBrowserTakeover[];
  approvalEpoch?: number;
  onApprovalDecide?: (
    decision: "approve" | "deny",
    reason?: string,
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
  ) => void;

  // Composer controls
  permissionMode: PermissionMode | null;
  onPermissionChange: (m: PermissionMode) => void;
  /** Goal 模式开关(与权限正交)。开启时这条消息当目标,跑到完成为止。 */
  goalEnabled: boolean;
  onGoalToggle: (next: boolean) => void;
  /** The session's persistent Goal, shown in a bar above the composer. */
  activeGoal?: ActiveGoal | null;
  /** A Goal control is in flight; the bar's controls stay disabled. */
  goalPending?: boolean;
  goalActivity?: GoalActivity;
  onUpdateGoal?: (objective: string) => void;
  onGoalPausedChange?: (paused: boolean) => void;
  onDeleteGoal?: () => void;
  modelOptions: ModelOption[];
  onModelPickerOpenChange?: (open: boolean) => void;
  /** Recover a blocked chat in the existing Session controls without changing its settings. */
  onShowSessionMode?: () => void;
  sessionModelError?: string;
  selectedExternalModel?: ModelOption;
  runtimeCapabilities?: SessionRuntimeCapabilities | null;
  activeModelKey: string | null;
  onModelChange: (
    opt: ModelOption,
    signal: AbortSignal,
  ) => void | boolean | Promise<void | boolean>;
  /** The Host's latest live reading; absent until a request reports one. */
  contextTokens?: number;
  contextMax?: number;
  singleTurnPromptTokens?: number;
  singleTurnCacheReadTokens?: number;
  singleTurnCacheCreationTokens?: number;
  cumulativePromptTokens?: number;
  cumulativeCacheReadTokens?: number;
  cumulativeCacheCreationTokens?: number;

  // Project picker (composer second row)
  projects: TrackedProject[];
  onSelectProject: (id: string | null) => void;
  onAddProject: () => void;
  /** Main-resolved configuration identity. Existing Sessions always use sessionId. */
  configurationTarget: RendererConfigurationTarget;
  /** False while authority is loading or its rootStatus is not ok. */
  configurationAvailable: boolean;
  /** Main-resolved active workspace root; null means path-based UI must fail closed. */
  conversationRoot: string | null;
  /** Main-resolved root identity used to constrain multi-root file discovery. */
  conversationRootId: string | null;
  /** Current Main-resolved root health for Session-relative Markdown links. */
  conversationRootStatus?: MarkdownRootStatus;
  repoStatus?: { clean: boolean; needsTrust?: boolean } | null;

  // Title shown above the composer in new-chat mode (empty stream)
  welcomeNode?: React.ReactNode;
  /**
   * Seed text to drop into the composer (without sending). Bump `composerSeedNonce`
   * to re-apply the same text. Used by the "新建自动化" entry to start a
   * conversational automation setup.
   */
  composerSeed?: string;
  composerSeedNonce?: number;
  /** Acknowledge the one-shot seed after it has replaced the draft. */
  onComposerSeedConsumed?: (nonce: number) => void;
  /** Composer draft state is owned by App so full-page routes don't lose it. */
  draft: string;
  onDraftChange: React.Dispatch<React.SetStateAction<string>>;
  beginVoiceDraft?: () => (text: string) => void;
  attachments: ImageAttachment[];
  onAttachmentsChange: React.Dispatch<React.SetStateAction<ImageAttachment[]>>;
  imageComposer?: import("./chat/useQuickChatImages").QuickChatImageComposer;
  composerMetadata?: ComposerMetadata;
  onComposerMetadataChange?: React.Dispatch<React.SetStateAction<ComposerMetadata>>;
  /** Comment anchors pinned from the panels; shown as chips above the composer. */
  anchors?: Anchor[];
  onRemoveAnchor?: (id: string) => void;
  onClearAnchors?: () => void;
}

const MAX_TEXTAREA_PX = 200;
// One-line floor for the auto-size. A mid-layout measurement (dock reflow on
// session switch) can report scrollHeight ~0; flooring here stops the box from
// collapsing to a sliver. Matches the textarea's CSS min-h backstop.
const MIN_TEXTAREA_PX = 36;

const EMPTY_PLUGIN_COMMANDS: PluginCommandDescriptor[] = [];

export function ChatView({
  variant = "main",
  localRuntime = true,
  composerDisabled: locked = false,
  recoveryPending = false,
  remoteFiles = [],
  onSelectRemoteFiles,
  onRemoveRemoteFile,
  messages,
  sessionFeed,
  onContextPackageCreated,
  onSummarizeToNewSession,
  handoffCharLimit,
  contextSelectionRequest,
  linkEvidence = NO_LINK_EVIDENCE,
  writerNotice,
  outputHistoryRecovery,
  deliveryEpoch = 0,
  engineSessionId,
  sendBucket,
  draftClientMessageId,
  onReadLinkResource,
  onPrepareLinkSubmission,
  onSend,
  onQueueInput,
  onForceSend,
  onCompactCommand,
  onStop,
  busy,
  compacting = false,
  autoCompacting = false,
  queuedInputCount = 0,
  pendingGoalAnswer,
  onCancelGoalAnswer,
  queuedInputItems = [],
  onClearQueuedInput,
  onRemoveQueuedInput,
  onResendQueuedInput,
  onGuideQueuedInput,
  activeProjectId,
  onAskUserAnswer,
  onKeepWaitingQuestion,
  onExtendGoal,
  onAttachImagePath,
  onPrepareAttachmentSession,
  onBeginAttachmentSelection,
  imageDetail,
  pendingApproval,
  browserTakeovers,
  approvalEpoch = 0,
  onApprovalDecide,
  permissionMode,
  onPermissionChange,
  goalEnabled,
  onGoalToggle,
  activeGoal,
  goalPending,
  goalActivity,
  onUpdateGoal,
  onGoalPausedChange,
  onDeleteGoal,
  modelOptions,
  onModelPickerOpenChange,
  onShowSessionMode,
  activeModelKey,
  sessionModelError: modelError,
  selectedExternalModel,
  runtimeCapabilities,
  onModelChange,
  contextTokens,
  contextMax,
  singleTurnPromptTokens,
  singleTurnCacheReadTokens,
  singleTurnCacheCreationTokens,
  cumulativePromptTokens,
  cumulativeCacheReadTokens,
  cumulativeCacheCreationTokens,
  projects,
  onSelectProject,
  onAddProject,
  configurationTarget,
  configurationAvailable,
  conversationRoot,
  conversationRootId,
  conversationRootStatus,
  repoStatus,
  welcomeNode,
  composerSeed,
  composerSeedNonce,
  onComposerSeedConsumed,
  draft,
  onDraftChange,
  beginVoiceDraft,
  attachments,
  onAttachmentsChange,
  imageComposer,
  composerMetadata,
  onComposerMetadataChange,
  anchors = [],
  onRemoveAnchor,
  onClearAnchors,
}: Props) {
  const { t } = useT();
  const [history, setHistory] = useState<string[]>(() =>
    localRuntime && variant === "main" ? loadHistory(activeProjectId) : [],
  );
  const [historyCursor, setHistoryCursor] = useState(-1);
  const liveDraftStash = useRef<string>("");
  const [isComposing, setIsComposing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const suggestionListboxId = useId();
  const { cancelCaretRestore, restoreCaret } = useComposerCaretRestore(
    textareaRef,
    draft,
    JSON.stringify([activeProjectId, engineSessionId, variant]),
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [localComposerMetadata, setLocalComposerMetadata] = useState(() =>
    emptyComposerMetadata(draft),
  );
  const {
    attachmentError: metadataAttachmentError,
    inputReferences,
    mentionReferences,
    localFilePaths,
  } = composerMetadata ?? localComposerMetadata;
  const attachmentError = imageComposer ? imageComposer.attachmentError : metadataAttachmentError;
  const updateMetadata = onComposerMetadataChange ?? setLocalComposerMetadata;
  function updateMetadataField<K extends keyof ComposerMetadata>(
    key: K,
    next: React.SetStateAction<ComposerMetadata[K]>,
    selection?: AttachmentSelection | null,
  ): void {
    if (key === "attachmentError" && imageComposer) {
      imageComposer.setAttachmentError(next as React.SetStateAction<string | null>);
      return;
    }
    const update = (current: ComposerMetadata): ComposerMetadata => {
      const value =
        typeof next === "function"
          ? (next as (value: ComposerMetadata[K]) => ComposerMetadata[K])(current[key])
          : next;
      return value === current[key] ? current : { ...current, [key]: value };
    };
    if (selection?.updateMetadata) selection.updateMetadata(update);
    else updateMetadata(update);
  }
  const setAttachmentError: React.Dispatch<React.SetStateAction<string | null>> = (next) =>
    updateMetadataField("attachmentError", next);
  const setInputReferences: React.Dispatch<React.SetStateAction<InputAttachmentMeta[]>> = (next) =>
    updateMetadataField("inputReferences", next);
  const setMentionReferences: React.Dispatch<
    React.SetStateAction<ComposerMetadata["mentionReferences"]>
  > = (next) => updateMetadataField("mentionReferences", next);
  const setLocalFilePaths: React.Dispatch<React.SetStateAction<string[]>> = (next) =>
    updateMetadataField("localFilePaths", next);
  const [dragOver, setDragOver] = useState(false);
  const [contextSelectionOpen, setContextSelectionOpen] = useState(false);
  // Lightbox for staged attachment thumbnails.
  const previews = useMemo(
    () =>
      attachments.flatMap((image) => {
        const preview = inlineImagePreview(image.dataUrl);
        return preview ? [{ image, src: preview.dataUrl }] : [];
      }),
    [attachments],
  );
  const [zoomed, setZoomed] = useState<{ items: LightboxItem[]; index: number } | null>(null);
  const historyAttachment = useHistoryAttachment();
  const setDraft = useCallback<Props["onDraftChange"]>(
    (next) => {
      cancelCaretRestore();
      onDraftChange(next);
    },
    [cancelCaretRestore, onDraftChange],
  );
  const setAttachments = imageComposer?.setAttachments ?? onAttachmentsChange;
  const mentionEditSelection = useRef<{ draft: string; start: number; end: number } | null>(null);
  const captureMentionEditSelection = (target = textareaRef.current) => {
    const start = target?.selectionStart ?? draft.length;
    mentionEditSelection.current = { draft, start, end: target?.selectionEnd ?? start };
  };
  useEffect(() => {
    setMentionReferences((current) => reconcileMentionReferences(current, draft));
  }, [draft]);
  const referencesForDraft = () =>
    currentMentionReferences(mentionReferences, draft).reduce(appendReference, inputReferences);
  const toast = useToast();
  const [linkIntents, setLinkIntents] = useState<ChatLinkResourceIntent[]>([]);
  const linkDeliveryEpochs = useRef(new Map<string, number>());
  useEffect(() => {
    if (!sendBucket) return;
    const previous = linkDeliveryEpochs.current.get(sendBucket) ?? 0;
    linkDeliveryEpochs.current.set(sendBucket, deliveryEpoch);
    if (previous === deliveryEpoch) return;
    // A recovery boundary revokes automatic Link continuations as well as
    // queued runs. Keep the user's composer/history, retire only delivery intent.
    linkProvenance.current = linkProvenance.current.filter(
      (intent) => intent.bucket !== sendBucket,
    );
    setLinkIntents((current) => current.filter((intent) => intent.bucket !== sendBucket));
  }, [sendBucket, deliveryEpoch]);

  const linkProvenance = useRef<ChatLinkResourceIntent[]>([]);
  const resolvedMcpRequests = useRef(new Set<string>());
  const mcpRequestKey = (intent: ChatLinkResourceIntent) =>
    `${intent.bucket}:${intent.cwd}:${intent.clientMessageId}:${intent.resourceId}:${intent.mcpRequest?.toolCallId}`;
  const sameLinkIntent = (left: ChatLinkResourceIntent, right: ChatLinkResourceIntent) =>
    left.bucket === right.bucket &&
    left.cwd === right.cwd &&
    left.clientMessageId === right.clientMessageId &&
    left.resourceId === right.resourceId &&
    left.backend === right.backend &&
    left.mcpRequest?.toolCallId === right.mcpRequest?.toolCallId;
  const consumeLinkIntent = (consumed: ChatLinkResourceIntent, reason?: "dismissed") => {
    if (consumed.mcpRequest) resolvedMcpRequests.current.add(mcpRequestKey(consumed));
    if (reason === "dismissed")
      linkProvenance.current = linkProvenance.current.filter(
        (intent) =>
          intent.bucket !== consumed.bucket ||
          intent.cwd !== consumed.cwd ||
          intent.clientMessageId !== consumed.clientMessageId ||
          intent.resourceId !== consumed.resourceId,
      );
    setLinkIntents((previous) => previous.filter((intent) => !sameLinkIntent(intent, consumed)));
  };
  const setLinkResumeConnection = (
    target: ChatLinkResourceIntent,
    resumeConnection: ChatLinkResourceIntent["resumeConnection"],
  ) =>
    setLinkIntents((previous) =>
      previous.map((intent) =>
        sameLinkIntent(intent, target) ? { ...intent, resumeConnection } : intent,
      ),
    );
  const rememberLinkSubmission = (text: string, expectedBucket?: string, retryId?: string) => {
    if (variant !== "main" || !sendBucket || !onReadLinkResource) return {};
    const resources = composerLinkResources(text);
    if (!resources.length) return {};
    // Materialize a first-send draft before recording its provenance. Subsequent reads can
    // then target a real session instead of the shared per-project draft bucket.
    const prepared = onPrepareLinkSubmission?.();
    if (!prepared || !prepared.cwd || isDraftBucket(prepared.bucket)) return {};
    if (expectedBucket && prepared.bucket !== expectedBucket) return {};
    const targetBucket = prepared.bucket;
    const cwd = prepared.cwd;
    const clientMessageId = retryId ?? crypto.randomUUID();
    const submitted = resources.map((resource) => ({
      ...resource,
      clientMessageId,
      bucket: targetBucket,
      cwd,
    }));
    linkProvenance.current = [
      ...linkProvenance.current.filter(
        (intent) =>
          intent.bucket !== targetBucket ||
          !resources.some((resource) => resource.resourceId === intent.resourceId),
      ),
      ...submitted,
    ].slice(-20);
    setLinkIntents((previous) =>
      [
        ...previous.filter(
          (intent) =>
            intent.bucket !== targetBucket ||
            !resources.some((resource) => resource.resourceId === intent.resourceId),
        ),
        ...submitted,
      ].slice(-20),
    );
    return { clientMessageId, bucket: targetBucket };
  };

  // A native file drag can leave the BrowserWindow and finish in another app.
  // Electron does not guarantee that the original element receives a drop or
  // dragend in that case, so never let the full-screen drop affordance survive
  // a window blur. dragend/drop cover drags that originate or finish here.
  useEffect(() => {
    if (!dragOver) return;
    const clearDragOver = (): void => setDragOver(false);
    window.addEventListener("blur", clearDragOver);
    window.addEventListener("dragend", clearDragOver);
    window.addEventListener("drop", clearDragOver);
    return () => {
      window.removeEventListener("blur", clearDragOver);
      window.removeEventListener("dragend", clearDragOver);
      window.removeEventListener("drop", clearDragOver);
    };
  }, [dragOver]);

  // ─── Voice input (听写) ───────────────────────────────────────────────
  // Record the mic → transcribe via core (window.codeshell.transcribeAudio) →
  // append the text to the draft for the user to edit (NOT auto-send). idle →
  // recording → transcribing → idle.
  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "transcribing">("idle");
  const mountedRef = useRef(true);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const voiceStartingRef = useRef(false);
  const audioChunksRef = useRef<Blob[]>([]);
  // Whether a transcription provider is configured (or fallback-reachable). When
  // false the mic button is disabled with a "configure in settings" tooltip,
  // instead of letting the user record and only then hit "no-audio-provider".
  const [sttAvailable, setSttAvailable] = useState(false);
  // Auto-stop a runaway recording so a forgotten mic can't rack up cost / hit
  // the provider's upload size limit. The user can still stop earlier manually.
  const MAX_RECORDING_MS = 120_000; // 2 min
  const maxDurationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (maxDurationTimerRef.current) {
        clearTimeout(maxDurationTimerRef.current);
        maxDurationTimerRef.current = null;
      }
      const recorder = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (recorder) {
        // Detach first: stop() normally fires onstop, which would otherwise
        // start transcription after the quick-chat surface has disappeared.
        recorder.onstop = null;
        recorder.ondataavailable = null;
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          // Best effort: tracks are stopped independently below.
        }
      }
      const stream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
      audioChunksRef.current = [];
    };
  }, []);

  // Probe transcription availability on mount + when the project changes, so the
  // mic button reflects whether voice input is usable right now.
  useEffect(() => {
    let cancelled = false;
    if (!localRuntime || !configurationAvailable || !conversationRoot) {
      setSttAvailable(false);
      return;
    }
    void window.codeshell
      .sttAvailable(conversationRoot)
      .then((r) => {
        if (!cancelled) setSttAvailable(r.available);
      })
      .catch(() => {
        if (!cancelled) setSttAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [configurationAvailable, conversationRoot, localRuntime]);

  const transcribeChunks = useCallback(
    async (blob: Blob, mimeType: string, writeVoice?: (text: string) => void) => {
      if (!mountedRef.current) return;
      setVoiceState("transcribing");
      try {
        const buf = await blob.arrayBuffer();
        if (!mountedRef.current) return;
        const res = await window.codeshell.transcribeAudio({
          cwd: conversationRoot ?? "",
          audio: buf,
          mimeType,
        });
        if (!mountedRef.current) return;
        if (res.ok) {
          const text = res.text.trim();
          if (text) {
            if (writeVoice) {
              writeVoice(text);
              return;
            }
            setDraft((current) =>
              current && !/\s$/.test(current) ? `${current} ${text}` : `${current}${text}`,
            );
            textareaRef.current?.focus();
          }
        } else if (res.error === "no-audio-provider") {
          toast({ message: t("chat.composer.voiceNoProvider"), variant: "error" });
        } else {
          toast({ message: t("chat.composer.voiceFailed"), variant: "error" });
        }
      } catch {
        if (mountedRef.current) {
          toast({ message: t("chat.composer.voiceFailed"), variant: "error" });
        }
      } finally {
        if (mountedRef.current) setVoiceState("idle");
      }
    },
    [conversationRoot, setDraft, toast, t],
  );

  const startRecording = useCallback(async () => {
    // Mic permission and getUserMedia are awaited while voiceState is still
    // idle; a second click in that window must not open a second recorder.
    if (voiceStartingRef.current || mediaRecorderRef.current) return;
    voiceStartingRef.current = true;
    try {
      const writeVoice = beginVoiceDraft?.();
      // macOS gates the mic at the OS level — request access first so the user
      // gets the system prompt (and we surface a clear message if denied).
      const access = await window.codeshell.ensureMicAccess();
      if (!mountedRef.current) return;
      if (!access.granted) {
        toast({ message: t("chat.composer.voicePermissionDenied"), variant: "error" });
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      mediaStreamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      const mr = new MediaRecorder(stream, { mimeType: mime });
      audioChunksRef.current = [];
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };
      mr.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop()); // release the mic
        if (mediaStreamRef.current === stream) mediaStreamRef.current = null;
        const blob = new Blob(audioChunksRef.current, { type: mr.mimeType });
        audioChunksRef.current = [];
        if (!mountedRef.current) return;
        if (blob.size > 0) void transcribeChunks(blob, mr.mimeType, writeVoice);
        else setVoiceState("idle");
      };
      mediaRecorderRef.current = mr;
      mr.start();
      setVoiceState("recording");
      // Cap recording length; auto-stop (→ transcribe what we have).
      if (maxDurationTimerRef.current) clearTimeout(maxDurationTimerRef.current);
      maxDurationTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        mediaRecorderRef.current?.stop();
        mediaRecorderRef.current = null;
      }, MAX_RECORDING_MS);
    } catch (err) {
      const stream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
      if (!mountedRef.current) return;
      const name = (err as Error)?.name;
      toast({
        message:
          name === "NotAllowedError" || name === "SecurityError"
            ? t("chat.composer.voicePermissionDenied")
            : t("chat.composer.voiceFailed"),
        variant: "error",
      });
      setVoiceState("idle");
    } finally {
      voiceStartingRef.current = false;
    }
  }, [beginVoiceDraft, transcribeChunks, toast, t]);

  const stopRecording = useCallback(() => {
    if (maxDurationTimerRef.current) {
      clearTimeout(maxDurationTimerRef.current);
      maxDurationTimerRef.current = null;
    }
    mediaRecorderRef.current?.stop();
    mediaRecorderRef.current = null;
  }, []);

  const onVoiceClick = useCallback(() => {
    if (voiceState === "recording") stopRecording();
    else if (voiceState === "idle") void startRecording();
    // transcribing: ignore clicks until it resolves.
  }, [voiceState, startRecording, stopRecording]);

  // @-mention state. `mention` is non-null while the caret sits inside
  // an @-token (no whitespace between the `@` and caret); `start` marks
  // the position of the `@` itself, `query` is everything typed after it.
  // `selected` is the index into the popover's flat item list and is
  // clamped by `mentionItems` (the popover bubbles its list back up).
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [mentionSelected, setMentionSelected] = useState(0);
  const [slash, setSlash] = useState<{ query: string } | null>(null);
  const [slashSelected, setSlashSelected] = useState(0);

  const [expandingPluginCommand, setExpandingPluginCommand] = useState(false);
  const configurationTargetKey =
    "sessionId" in configurationTarget
      ? `session:${configurationTarget.sessionId}`
      : "projectId" in configurationTarget
        ? `project:${configurationTarget.projectId}`
        : "no-repo";
  // Whose draft this composer edits now. An asynchronous result started for
  // one conversation must not be written into another's draft.
  const draftOwner = `${sendBucket ?? ""}\u0000${configurationTargetKey}`;
  const draftOwnerRef = useRef(draftOwner);
  draftOwnerRef.current = draftOwner;
  const pluginCommandTarget = useMemo(
    () => configurationTarget,
    // Stable identity avoids re-running discovery when a wrapper recreates the
    // same one-key target object during an unrelated composer render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [configurationTargetKey],
  );

  const needsPluginCommands =
    localRuntime && configurationAvailable && draft.trimStart().startsWith("/");
  const [pluginRevision, setPluginRevision] = useState(0);
  const commandRequest = useMemo(
    () => (needsPluginCommands ? { target: pluginCommandTarget, revision: pluginRevision } : null),
    [needsPluginCommands, pluginCommandTarget, pluginRevision],
  );
  const [commandResult, setCommandResult] = useState<{
    request: NonNullable<typeof commandRequest>;
    commands: PluginCommandDescriptor[];
  } | null>(null);
  const pendingSlashSubmit = useRef<{ owner: string; draft: string } | null>(null);
  useEffect(() => {
    if (!needsPluginCommands) return;
    const refresh = () => setPluginRevision((revision) => revision + 1);
    window.addEventListener("codeshell:settings-changed", refresh);
    const off = window.codeshell.onPluginCommandsChanged?.(refresh);
    return () => {
      window.removeEventListener("codeshell:settings-changed", refresh);
      off?.();
    };
  }, [needsPluginCommands]);
  useEffect(() => {
    if (!commandRequest) return;
    let cancelled = false;
    const load = async () => {
      let commands: PluginCommandDescriptor[] = [];
      try {
        commands = (await window.codeshell.listPluginCommands?.(commandRequest.target)) ?? [];
      } catch {
        // Built-in commands remain available when discovery fails.
      }
      if (!cancelled) setCommandResult({ request: commandRequest, commands });
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [commandRequest]);
  const pluginCommands =
    commandResult?.request === commandRequest ? commandResult.commands : EMPTY_PLUGIN_COMMANDS;

  const activeModel = selectedExternalModel ?? modelOptions.find(o => o.key === activeModelKey);
  const scoped = localRuntime && variant === "main" && !!globalThis.window?.codeshell?.sessionV3;
  const modelPolicy = composerModelPolicy({
    capabilities: runtimeCapabilities,
    goalActive: !!(goalEnabled || (activeGoal && !activeGoal.paused)),
    permissionMode,
  });
  // A first read in flight is not an error: the send reads and checks the
  // capabilities itself. Only a failed read or a known mismatch blocks here.
  const externalPolicyError =
    scoped &&
    runtimeCapabilities !== undefined &&
    modelPolicy.error &&
    t(
      modelPolicy.error === "pending"
        ? "misc.app.reselectSessionModel"
        : `chat.model.${modelPolicy.error}`,
    );
  // Quick Chat inherits a model at dispatch. The Host validates its images.
  const activeSupportsVision = variant === "quickChat" || activeModel?.supportsVision === true;
  const slashCommands = useMemo<SlashCommandItem[]>(() => {
    const commands: SlashCommandItem[] = [];
    if (onCompactCommand) {
      commands.push({
        kind: "builtin",
        name: "/compact",
        title: t("chat.slash.compactTitle"),
        description: t("chat.slash.compactDescription"),
      });
    }
    if (localRuntime && variant === "main") {
      commands.push({
        kind: "builtin",
        name: "/loop",
        title: t("chat.slash.loopTitle"),
        description: t("chat.slash.loopDescription"),
        argumentHint: "<objective>",
      });
    }
    commands.push(
      ...toPluginSlashCommandItems(pluginCommands, (pluginName) =>
        t("chat.slash.pluginProvidedBy", { plugin: pluginName }),
      ),
    );
    return commands;
  }, [onCompactCommand, pluginCommands, t, variant, localRuntime]);
  const slashItems = useMemo(() => {
    if (!slash) return [];
    return filterSlashCommandItems(slashCommands, slash.query);
  }, [slash, slashCommands]);

  // Seed the composer from outside (e.g. the "新建自动化" entry) without
  // sending. Keyed on the nonce so re-clicking re-applies the same text.
  useEffect(() => {
    if (composerSeed && composerSeed.length > 0) {
      // A hidden composer may already contain unsent user text. Never discard
      // it when another surface contributes a starter prompt; append with a
      // visible paragraph boundary. Fresh automation drafts remain unchanged
      // because their new session starts empty.
      setDraft((current) =>
        current.trim().length > 0 ? `${current}\n\n${composerSeed}` : composerSeed,
      );
      onComposerSeedConsumed?.(composerSeedNonce ?? 0);
      restoreCaret("end");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerSeedNonce]);

  useEffect(() => {
    setHistory(localRuntime && variant === "main" ? loadHistory(activeProjectId) : []);
    setHistoryCursor(-1);
    liveDraftStash.current = "";
  }, [activeProjectId, variant, localRuntime]);

  // Auto-size the composer to its content by measuring scrollHeight. The catch:
  // scrollHeight is only right once the textarea is actually laid out at its
  // final width. When the right dock opens/closes or the user switches sessions,
  // the width reflows — and a measurement taken mid-reflow reads ~0 and collapses
  // the box. Earlier attempts (re-running on `draft` / `engineSessionId`) failed
  // because they re-measured at a moment the layout was STILL unstable.
  //
  // The fix is to re-measure when the layout actually settles, not when we guess
  // it might have. A ResizeObserver on the textarea fires whenever its box size
  // changes — dock toggle, session-switch reflow, window resize — so the height
  // is recomputed against the real, settled width every time. The clamp keeps it
  // between one line and the max; the CSS `min-h-*` is a static backstop for the
  // instant before the observer's first callback.
  // Auto-size the composer to its content. The earlier "collapse" wasn't here —
  // the textarea always measured fine (36px); the composer BLOCK was being
  // flex-shrunk by the message stream (see the `shrink-0` on its wrapper). This
  // just grows the textarea with content, capped at MAX.
  const measureComposer = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(Math.max(ta.scrollHeight, MIN_TEXTAREA_PX), MAX_TEXTAREA_PX) + "px";
  }, []);

  // Re-measure on content change (typing/clearing doesn't always change the
  // box's outer size, so the observer alone wouldn't catch it).
  useLayoutEffect(() => {
    measureComposer();
  }, [draft, measureComposer]);

  // Re-measure on any layout change to the textarea's own box (dock open/close,
  // session-switch reflow, window resize). Mounts once; observes the element.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureComposer());
    ro.observe(ta);
    return () => ro.disconnect();
  }, [measureComposer]);

  // Compaction holds delivery for this conversation while its composer stays editable.
  // A damaged history fences delivery while preserving the editable draft.
  const composerDisabled = locked || recoveryPending;
  const controlsDisabled = composerDisabled || busy || compacting || expandingPluginCommand;
  const inputDisabled = composerDisabled || expandingPluginCommand;
  // The goal's open question is answered here, in the one composer. A blocking
  // ask_user card goes first; the goal question then waits its turn.
  const goalQuestion = goalQuestionOf(activeGoal);
  const questionKey = goalReplyKey(activeGoal, goalQuestion?.text);
  const pendingAnswer =
    pendingGoalAnswer && questionKey && pendingGoalAnswer.goalReplyKey === questionKey
      ? pendingGoalAnswer
      : undefined;
  const goalQuestionOpen =
    variant === "main" &&
    !!goalQuestion &&
    !activeGoal?.paused &&
    !pendingAnswer &&
    !messages.some((m) => m.kind === "ask_user" && m.answer === undefined && !m.asynchronous);
  const [failedGoalReply, setFailedGoalReply] = useState<string | null>(null);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const teamContext = useTeamChat();
  const teamChat = variant === "main" ? teamContext : null;
  const recipients = previewTeamRecipients(teamChat, draft);
  const botContext = React.useContext(BotChatContext);
  const bot = variant === "main" ? botContext : null;
  const sessionModelError = modelError ?? (teamChat?.dispatchUnavailable && teamChat.team.steps
    ? t("digitalHumans.chat.workflowModel")
    : undefined);
  const botPlaceholder = bot && t(
    teamChat?.active.lead
      ? teamChat.canMention && teamChat.recipients.length
        ? "digitalHumans.bot.mentionHint"
        : "digitalHumans.bot.groupHint"
      : "digitalHumans.bot.messageHint",
  );
  const teamPlaceholder = teamChat && t(
    !teamChat.active.lead ? "digitalHumans.chat.privateInput"
      : teamChat.canMention && teamChat.recipients.length ? "digitalHumans.chat.groupInput"
        : "digitalHumans.chat.leadInput",
    { name: teamChat.active.label },
  );
  const placeholder = expandingPluginCommand
    ? t("chat.composer.placeholderExpandingCommand")
    : compacting
      ? t("chat.composer.placeholderCompacting")
      : goalQuestionOpen && (!busy || !goalQuestion?.parked)
        ? t("chat.goal.replyPlaceholder")
        : busy
          ? t(bot ? "digitalHumans.bot.followUpHint" : "chat.composer.placeholderBusy")
          : botPlaceholder ??
            teamPlaceholder ??
            t(
              variant === "quickChat"
                ? "panels.quickChat.placeholder"
                : "chat.composer.placeholderIdle",
            );

  const closeMention = (): void => {
    setMention(null);
    setMentionSelected(0);
  };

  const closeSlash = (): void => {
    setSlash(null);
    setSlashSelected(0);
  };

  const editRecipients = (next: string) => {
    if (isComposing || inputDisabled || textareaRef.current?.value !== draft) return;
    if (onBeginAttachmentSelection && !onBeginAttachmentSelection()?.isCurrent()) return;
    setDraft(next);
    closeMention();
    closeSlash();
    restoreCaret(next.length, next);
  };

  // The actual composer owns its caret, draft and metadata. A participant
  // action cannot target a hidden composer or create/send a second input.
  useLayoutEffect(() => {
    if (!teamChat?.active.lead || contextSelectionOpen || locked || expandingPluginCommand) return;
    const { composer } = teamChat;
    composer.current = (insert) => {
      const field = textareaRef.current;
      if (!field || field.disabled || field.value !== draft || isComposing) return;
      if (onBeginAttachmentSelection && !onBeginAttachmentSelection()?.isCurrent()) return;
      const position = "prompt" in insert ? draft.length : field.selectionEnd;
      const next = insertTeamText(draft, position, position, insert);
      setDraft(next.text);
      closeMention();
      closeSlash();
      restoreCaret(next.caret, next.text);
    };
    return () => { composer.current = null; };
  });

  const updateInlinePickers = (value: string, caret: number): void => {
    const nextMention = localRuntime ? detectMention(value, caret) : null;
    if (nextMention) {
      if (!mention || mention.query !== nextMention.query) setMentionSelected(0);
      setMention(nextMention);
      if (slash) closeSlash();
      return;
    }

    if (mention) closeMention();

    const nextSlash =
      localRuntime || slashCommands.length > 0 ? detectSlashCommand(value, caret) : null;
    if (nextSlash) {
      if (!slash || slash.query !== nextSlash.query) setSlashSelected(0);
      setSlash(nextSlash);
    } else if (slash) {
      closeSlash();
    }
  };

  useEffect(() => {
    setSlashSelected((s) => (slashItems.length === 0 ? 0 : Math.min(s, slashItems.length - 1)));
  }, [slashItems]);

  const addLocalFilePaths = (
    paths: readonly string[],
    origin: "os-drop" | "file-panel" | "picker",
    selection = onBeginAttachmentSelection?.(),
  ): void => {
    if (onBeginAttachmentSelection && !selection?.isCurrent()) return;
    const normalized = normalizeLocalFilePaths(paths);
    if (normalized.length === 0) return;
    const combined = normalizeLocalFilePaths([...localFilePaths, ...normalized]);
    const accepted = combined.filter((path) => !localFilePaths.includes(path));
    if (accepted.length === 0) return;
    updateMetadataField("localFilePaths", combined, selection);

    const attachmentContext = selection ? selection.prepare() : onPrepareAttachmentSession?.();
    if (!attachmentContext) return;
    updateMetadataField(
      "inputReferences",
      (current) =>
        accepted.reduce(
          (references, path) =>
            appendReference(
              references,
              referenceFromAbsPath(
                path,
                attachmentContext.cwd ?? conversationRoot,
                attachmentContext.sessionId ?? engineSessionId,
                origin,
              ),
            ),
          current,
        ),
      selection,
    );
  };

  const removeLocalFilePath = (path: string): void => {
    setLocalFilePaths((current) => current.filter((item) => item !== path));
    setInputReferences((current) =>
      current.filter((item) => item.absPath !== path || item.origin === "mention"),
    );
  };

  const applyMentionPick = (item: MentionItem): void => {
    if (!mention) return;
    const selection = onBeginAttachmentSelection?.();
    if (onBeginAttachmentSelection && !selection?.isCurrent()) return;
    const ta = textareaRef.current;
    const caret = ta?.selectionStart ?? draft.length;
    if (item.kind === "member") {
      const actor = teamChat?.canMention &&
        teamChat.recipients.find((m) => m.sessionId === item.member.sessionId);
      if (!actor) return closeMention();
      const next = insertTeamText(draft, mention.start, caret, {
        mention: actor.label,
      });
      setDraft(next.text);
      closeMention();
      restoreCaret(next.caret, next.text);
      return;
    }
    const before = draft.slice(0, mention.start);
    const after = draft.slice(caret);
    const insertion =
      item.kind === "skill"
        ? `@${item.skill.name} `
        : item.kind === "recent"
          ? `@${item.attachment.path} `
          : `@${item.file.path} `;
    const next = before + insertion + after;
    if (item.kind === "file") {
      const attachmentContext = selection ? selection.prepare() : onPrepareAttachmentSession?.();
      updateMetadataField(
        "mentionReferences",
        (cur) =>
          bindMentionReference(
            cur,
            next,
            before.length,
            before.length + insertion.length - 1,
            referenceFromFileHit(
              item.file,
              attachmentContext?.cwd ?? conversationRoot,
              attachmentContext?.sessionId ?? engineSessionId,
            ),
          ),
        selection,
      );
    } else if (item.kind === "recent") {
      updateMetadataField(
        "mentionReferences",
        (cur) =>
          bindMentionReference(
            cur,
            next,
            before.length,
            before.length + insertion.length - 1,
            item.attachment,
          ),
        selection,
      );
    }
    setDraft(next);
    closeMention();
    // After React paints, restore caret to the end of the inserted token.
    const nextCaret = before.length + insertion.length;
    restoreCaret(nextCaret, next);
  };

  const completeSlashCommand = (item: SlashCommandItem): void => {
    const nextDraft = completedSlashCommandDraft(item);
    setDraft(nextDraft);
    closeSlash();
    restoreCaret(nextDraft.length, nextDraft);
  };

  const expandPluginSlashCommand = async (
    item: Extract<SlashCommandItem, { kind: "plugin" }>,
    rawArguments: string,
  ): Promise<void> => {
    if (compacting || expandingPluginCommand || !configurationAvailable) return;
    if (typeof window.codeshell.expandPluginCommand !== "function") {
      toast({ message: t("chat.slash.pluginExpandUnavailable"), variant: "error" });
      return;
    }
    setExpandingPluginCommand(true);
    closeSlash();
    const owner = draftOwnerRef.current;
    try {
      const result = await window.codeshell.expandPluginCommand(
        pluginCommandTarget,
        item.pluginCommandName,
        rawArguments,
      );
      if (!mountedRef.current) return;
      if (draftOwnerRef.current !== owner) {
        toast({ message: t("chat.slash.pluginExpandStale") });
        return;
      }
      setDraft(result.prompt);
      setHistoryCursor(-1);
      liveDraftStash.current = "";
      toast({ message: t("chat.slash.pluginExpanded"), variant: "success" });
      restoreCaret(result.prompt.length, result.prompt);
    } catch (error) {
      if (!mountedRef.current) return;
      toast({
        message: t("chat.slash.pluginExpandFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
        variant: "error",
      });
    } finally {
      if (mountedRef.current) setExpandingPluginCommand(false);
    }
  };

  const executeSlashCommand = (item: SlashCommandItem, rawArguments = ""): void => {
    if (compacting || expandingPluginCommand) return;
    if (item.kind === "plugin") {
      void expandPluginSlashCommand(item, rawArguments);
      return;
    }
    if (item.name === "/compact") {
      if (!onCompactCommand) return;
      onCompactCommand();
      setDraft("");
      setInputReferences([]);
      setMentionReferences({ draft: "", bindings: [] });
      setLocalFilePaths([]);
      setAttachmentError(null);
      setHistoryCursor(-1);
      liveDraftStash.current = "";
      closeSlash();
    }
  };

  const submit = (): void => {
    if (inputDisabled || recipients?.blocked) return;
    if (sessionModelError || externalPolicyError) return;
    if (commandRequest && commandResult?.request !== commandRequest) {
      pendingSlashSubmit.current = { owner: draftOwner, draft };
      return;
    }
    const pluginInvocation = parsePluginSlashInvocation(draft, slashCommands);
    if (pluginInvocation) {
      executeSlashCommand(pluginInvocation.command, pluginInvocation.rawArguments);
      return;
    }
    const loopInvocation = parseLoopSlashInvocation(draft, slashCommands);
    if (loopInvocation && (busy || compacting)) {
      toast({ message: t("chat.slash.loopBusy"), variant: "error" });
      return;
    }
    // Some embedded variants (quick chat) intentionally do not support the
    // main session's queued-input pipeline. Keep the draft intact while busy.
    if ((busy || compacting) && !onQueueInput) return;
    const text = draft.trim();
    const hasImages = attachments.length > 0;
    const hasAnchors = anchors.length > 0;
    const hasLocalFiles = localFilePaths.length > 0;
    if (!text && !hasImages && !hasAnchors && !hasLocalFiles && remoteFiles.length === 0) return;
    const compactCommand = slashCommands.find(
      (command): command is Extract<SlashCommandItem, { kind: "builtin" }> =>
        command.kind === "builtin" && command.name === "/compact",
    );
    if (text === "/compact" && !hasImages && !hasAnchors && !hasLocalFiles && compactCommand) {
      executeSlashCommand(compactCommand);
      return;
    }
    // Block send when there are images but the active model can't accept
    // them. The inline banner under the same condition already explains why
    // and offers to remove the images, so this adds no second message.
    if (hasImages && !activeSupportsVision) return;
    if (hasImages && attachments.some((img) => !img.path)) {
      setAttachmentError(t("chat.attachment.missingPath"));
      return;
    }
    const engineText = loopInvocation ? buildLoopCommandPrompt(loopInvocation.rawArguments) : text;
    const withLocalFiles = buildMessageWithLocalFilePaths(
      engineText,
      localFilePaths,
      t("chat.composer.localFilePaths"),
    );
    // Anchors (diff/browser/file comments) are prepended as a structured block
    // so the model can pin each comment to its exact location.
    const withAnchors = encodeAnchorsForWire(withLocalFiles, anchors);
    const displayWithLocalFiles = buildMessageWithLocalFilePaths(
      text,
      localFilePaths,
      t("chat.composer.localFilePaths"),
    );
    const displayWithAnchors = encodeAnchorsForWire(displayWithLocalFiles, anchors);
    const displayPayload = encodeAttachmentsForWire(displayWithAnchors, attachments);
    const runAttachments = [...toRunAttachments(attachments), ...referencesForDraft()];
    // Only the text actually submitted by this composer contributes authorization candidates.
    // Attachment paths, injected prompts, tool results and replayed messages cannot register one.
    const answering = goalQuestionOpen && !loopInvocation && (!busy || !goalQuestion?.parked);
    const answerKey = answering ? questionKey : undefined;
    const retryId = answering ? undefined : draftClientMessageId;
    const linkSubmission = rememberLinkSubmission(
      text,
      answering ? sendBucket : undefined,
      retryId,
    );
    const routeOpts = {
      ...(sendBucket ? { bucket: sendBucket } : {}),
      ...(retryId ? { clientMessageId: retryId } : {}),
      ...linkSubmission,
    };
    if (compacting || (busy && (!answerKey || runAttachments.length > 0)))
      onQueueInput?.(withAnchors, {
        ...routeOpts,
        goalReplyKey: answerKey,
        attachments: runAttachments,
        displayText: displayPayload,
      });
    else {
      // A message typed while the goal waits on its question is the answer:
      // it continues that goal instead of starting a new one.
      const question = answering ? goalQuestion?.text : undefined;
      const sent = onSend(withAnchors, {
        ...routeOpts,
        attachments: runAttachments,
        displayText: displayPayload,
        suppressGoal: loopInvocation !== null,
        ...(question ? { continueGoal: true, goalReplyKey: answerKey } : {}),
      });
      if (sent === false) return;
      if (question) {
        setFailedGoalReply(null);
        void Promise.resolve(sent).catch(() => {
          // Not sent: the question is still open, so give the answer back.
          setFailedGoalReply(question);
          // (Unless the user has already typed something else meanwhile.)
          if (!latestDraft.current || latestDraft.current === draft) setDraft(draft);
        });
      }
    }
    // Snap the stream to the bottom + re-arm follow regardless of scroll pos.
    setSendEpoch((n) => n + 1);
    // Reusing the main composer must not make ephemeral side prompts durable.
    if (localRuntime && withLocalFiles && variant === "main") {
      setHistory(pushHistory(activeProjectId, withLocalFiles));
    }
    setDraft("");
    closeMention();
    closeSlash();
    setAttachments([]);
    setInputReferences([]);
    setMentionReferences({ draft: "", bindings: [] });
    setLocalFilePaths([]);
    setAttachmentError(null);
    setHistoryCursor(-1);
    liveDraftStash.current = "";
    onClearAnchors?.();
  };

  // Enter can follow a pasted command before discovery completes. Replay once
  // with the current composer state, only while the same draft still owns it.
  useEffect(() => {
    const pending = pendingSlashSubmit.current;
    if (!pending) return;
    if (!commandRequest || pending.owner !== draftOwner || pending.draft !== draft) {
      pendingSlashSubmit.current = null;
    } else if (commandResult?.request === commandRequest) {
      pendingSlashSubmit.current = null;
      submit();
    }
  });

  // Images whose conversation workspace could not be read yet. They stay with
  // the composer that received them until the user retries or discards them.
  const [stagingRetry, setStagingRetry] = useState<{
    owner: string;
    items: Array<{ files: File[]; origin: "paste" | "os-drop" | "picker" }>;
  } | null>(null);
  const visibleStagingRetry = stagingRetry?.owner === draftOwner ? stagingRetry : null;
  const retryStaging = async (): Promise<void> => {
    const pending = visibleStagingRetry;
    if (!pending) return;
    setStagingRetry(null);
    for (const item of pending.items) await acceptFiles(item.files, item.origin);
  };

  const attachmentSelectionIsCurrent = (selection: AttachmentSelection | null | undefined) =>
    mountedRef.current && (!onBeginAttachmentSelection || Boolean(selection?.isCurrent()));

  const acceptFiles = async (
    files: File[],
    origin: "paste" | "os-drop" | "picker",
    selection?: AttachmentSelection | null,
  ) => {
    if (composerDisabled) return;
    if (files.length === 0) return;
    if (!localRuntime) {
      await onSelectRemoteFiles?.(files);
      return;
    }
    if (selection === undefined) selection = onBeginAttachmentSelection?.();
    const imageSelection = imageComposer?.beginSelection();
    const selectionIsCurrent = () =>
      attachmentSelectionIsCurrent(selection) &&
      (!imageComposer || Boolean(imageSelection?.isCurrent()));
    if (!selectionIsCurrent()) return;
    if (imageSelection) imageSelection.setAttachmentError(null);
    else updateMetadataField("attachmentError", null, selection);
    const { accepted, errors } = await buildAttachments(files, attachments);
    if (!selectionIsCurrent()) return;
    let attachmentErrorsCommitted = false;
    if (accepted.length > 0) {
      // Compress before staging so the chip thumbnail and the wire
      // payload share the same bytes — keeps the UI honest about what
      // will actually be sent. compressBatch never throws; it falls
      // back to the original if encoding fails (engine policy still
      // gates oversize bytes downstream).
      const compressed = await compressBatch(accepted, imageDetail);
      if (!selectionIsCurrent()) return;
      const context = selection
        ? await (selection.prepareWhenReady?.() ?? selection.prepare())
        : onPrepareAttachmentSession?.();
      if (!selectionIsCurrent()) return;
      if (!context) {
        errors.push({
          kind: "staging-failed",
          message: t("chat.attachment.stagingUnavailable"),
        });
        // Keep the user's images as unsent; they can retry once the
        // conversation's workspace is readable instead of losing them.
        const owner = draftOwnerRef.current;
        setStagingRetry((current) =>
          current?.owner === owner
            ? { owner, items: [...current.items, { files, origin }] }
            : { owner, items: [{ files, origin }] },
        );
      } else {
        try {
          const staged = await Promise.all(
            compressed.map(async (att) => {
              const meta = await window.codeshell.stageAttachmentImageDataUrl({
                cwd: context.cwd,
                sessionId: context.sessionId,
                name: att.name,
                mime: att.mime,
                dataUrl: att.dataUrl,
                origin,
              });
              return {
                ...att,
                id: meta.id,
                path: meta.path,
                relPath: meta.relPath,
                absPath: meta.absPath,
                sha256: meta.sha256,
                origin: meta.origin,
                sessionId: meta.sessionId,
                createdAt: meta.createdAt,
                size: meta.size,
                mime: meta.mime ?? att.mime,
              };
            }),
          );
          if (!selectionIsCurrent()) return;
          if (selection) {
            selection.appendImages(
              staged,
              t("chat.attachment.tooManySimple", { max: ATTACHMENT_LIMITS.maxImagesPerMessage }),
              errors.map((error) => error.message),
            );
            attachmentErrorsCommitted = true;
          } else if (imageSelection) {
            imageSelection.appendImages(
              staged,
              t("chat.attachment.tooManySimple", { max: ATTACHMENT_LIMITS.maxImagesPerMessage }),
              errors.map((error) => error.message),
            );
            attachmentErrorsCommitted = true;
          } else setAttachments((cur) => [...cur, ...staged]);
        } catch (e) {
          if (!selectionIsCurrent()) return;
          errors.push({
            kind: "staging-failed",
            message: t("chat.attachment.stagingFailed", {
              message: (e as Error).message,
            }),
          });
        }
      }
    }
    if (!attachmentErrorsCommitted && selectionIsCurrent() && errors.length > 0) {
      const message = errors.map((e) => e.message).join("；");
      if (imageSelection) imageSelection.setAttachmentError(message);
      else updateMetadataField("attachmentError", message, selection);
    }
  };

  // An image dragged from the Files Panel. Hosts without their own handler
  // (Quick Chat) attach it here as a path-backed image, and fall back to a path
  // reference when it cannot be read as an image: a drop is never discarded.
  const attachDroppedImagePath = async (absPath: string): Promise<void> => {
    if (onAttachImagePath) {
      onAttachImagePath(absPath);
      return;
    }
    const selection = onBeginAttachmentSelection?.();
    const imageSelection = imageComposer?.beginSelection();
    const selectionIsCurrent = () =>
      attachmentSelectionIsCurrent(selection) &&
      (!imageComposer || Boolean(imageSelection?.isCurrent()));
    if (!selectionIsCurrent()) return;
    const context = selection
      ? await (selection.prepareWhenReady?.() ?? selection.prepare())
      : onPrepareAttachmentSession?.();
    if (!selectionIsCurrent()) return;
    const dataUrl = context
      ? await window.codeshell
          .readImageDataUrl(absPath, { cwd: context.cwd, sessionId: context.sessionId })
          .catch(() => null)
      : null;
    if (!selectionIsCurrent()) return;
    if (!context || !dataUrl) {
      addLocalFilePaths([absPath], "file-panel", selection);
      return;
    }
    const sha256 = await sha256FromDataUrl(dataUrl).catch(() => undefined);
    if (!selectionIsCurrent()) return;
    const { attachment, error } = buildPathAttachment(absPath, dataUrl, attachments, {
      path: absPath,
      absPath,
      sha256,
      origin: "file-panel",
      sessionId: context.sessionId,
    });
    const overflow = t("chat.attachment.tooManySimple", {
      max: ATTACHMENT_LIMITS.maxImagesPerMessage,
    });
    if (!attachment) {
      const message = error?.message ?? t("chat.attachment.readFailedPath", { path: absPath });
      if (imageSelection) imageSelection.setAttachmentError(message);
      else updateMetadataField("attachmentError", message, selection);
    } else if (selection) selection.appendImages([attachment], overflow, []);
    else if (imageSelection) imageSelection.appendImages([attachment], overflow, []);
    else setAttachments((cur) => [...cur, attachment]);
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    captureMentionEditSelection(e.currentTarget);
    const imageFiles = filesFromClipboard(e.clipboardData?.items ?? null);
    if (imageFiles.length === 0) return;
    e.preventDefault();
    await acceptFiles(imageFiles, "paste");
  };

  const removeAttachment = (id: string) => {
    setAttachments((cur) => cur.filter((a) => a.id !== id));
  };

  const acceptComposerFiles = async (
    files: File[],
    origin: "os-drop" | "picker",
  ): Promise<void> => {
    if (composerDisabled || files.length === 0) return;
    if (!localRuntime) {
      await onSelectRemoteFiles?.(files);
      return;
    }
    const selection = onBeginAttachmentSelection?.();
    if (!attachmentSelectionIsCurrent(selection)) return;
    updateMetadataField("attachmentError", null, selection);
    const images: File[] = [];
    const paths: string[] = [];
    const unavailable: string[] = [];

    for (const file of files) {
      const path = pathForRendererFile(file);
      if (file.type.startsWith("image/") || (path && classifyPath(path) === "image")) {
        images.push(file);
      } else if (path) {
        paths.push(path);
      } else {
        unavailable.push(file.name || t("chat.attachment.unnamed"));
      }
    }

    if (images.length > 0) await acceptFiles(images, origin, selection);
    if (!attachmentSelectionIsCurrent(selection)) return;
    if (paths.length > 0) addLocalFilePaths(paths, origin, selection);
    if (unavailable.length > 0) {
      updateMetadataField(
        "attachmentError",
        t("chat.composer.filePathUnavailable", { names: unavailable.join("、") }),
        selection,
      );
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (isComposing || e.nativeEvent.isComposing) return;
    if (e.key === "Backspace" || e.key === "Delete") captureMentionEditSelection(e.currentTarget);

    if (slash) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeSlash();
        return;
      }
      if (slashItems.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashSelected((s) => (s + 1) % slashItems.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashSelected((s) => (s - 1 + slashItems.length) % slashItems.length);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          const pick = slashItems[Math.min(slashSelected, slashItems.length - 1)];
          if (pick) completeSlashCommand(pick);
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          const pick = slashItems[Math.min(slashSelected, slashItems.length - 1)];
          if (!pick) return;
          if (draft.trim() === pick.name) executeSlashCommand(pick);
          else completeSlashCommand(pick);
          return;
        }
      }
    }

    // While the @-mention popover is open, intercept navigation keys.
    // Backspace falls through so the user can edit the query naturally;
    // detectMention runs in onChange and will close the popover if the
    // edit kills the @-token.
    if (mention) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMention();
        return;
      }
      if (mentionItems.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionSelected((s) => (s + 1) % mentionItems.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionSelected((s) => (s - 1 + mentionItems.length) % mentionItems.length);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const pick = mentionItems[Math.min(mentionSelected, mentionItems.length - 1)];
          if (pick) applyMentionPick(pick);
          return;
        }
      }
    }

    if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      submit();
      return;
    }

    const browsingHistory = historyCursor !== -1;
    const canEnterHistory =
      (e.key === "ArrowUp" || e.key === "ArrowDown") && (draft.length === 0 || browsingHistory);

    if (!canEnterHistory) return;

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (history.length === 0) return;
      if (!browsingHistory) liveDraftStash.current = draft;
      const next = Math.min(historyCursor + 1, history.length - 1);
      setHistoryCursor(next);
      setDraft(history[next]);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!browsingHistory) return;
      const next = historyCursor - 1;
      if (next < 0) {
        setHistoryCursor(-1);
        setDraft(liveDraftStash.current);
      } else {
        setHistoryCursor(next);
        setDraft(history[next]);
      }
    }
  };

  // Keep unanswered questions in the composer's question region. They share
  // its stable bottom edge; the stream only keeps answered records.
  // The blocking question leads; answer-later questions follow without
  // taking focus. The latest TaskList lives in the TopBar status popover.
  let openAsk: AskUserMessage | null = null;
  const openAsyncAsks: AskUserMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind !== "ask_user" || m.answer !== undefined) continue;
    if (m.asynchronous) openAsyncAsks.unshift(m);
    else if (!openAsk) openAsk = m;
  }
  // A card names the session that asked; this view adds the bucket it shows,
  // so an answer never goes to another session that reused the request id.
  const answerQuestion = useCallback<AskUserAnswerHandler>(
    (requestId, answer, skip, origin) =>
      onAskUserAnswer?.(requestId, answer, skip, {
        ...origin,
        ...(sendBucket ? { bucket: sendBucket } : {}),
      }),
    [onAskUserAnswer, sendBucket],
  );
  const keepWaitingOnQuestion = useCallback(async (question: AskUserMessage) => {
    if (!question.engineSessionId) throw new Error("question has no session route");
    const response = (await window.codeshell.keepWaitingForQuestion(
      question.engineSessionId,
      question.requestId,
    )) as { error?: { message?: string } } | undefined;
    if (response?.error) throw new Error(response.error.message ?? "keep waiting failed");
  }, []);
  const previousQuestion = useRef<string | null>(null);
  const stickyQuestionRef = useRef<HTMLDivElement>(null);
  const questionDockRef = useRef<HTMLDivElement>(null);
  const questionComposerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const hadQuestion = previousQuestion.current !== null;
    previousQuestion.current = openAsk?.requestId ?? null;
    const composer = textareaRef.current;
    if (
      hadQuestion &&
      !openAsk &&
      document.activeElement === document.body &&
      composer?.getClientRects().length
    ) {
      composer.focus({ preventScroll: true });
    }
  }, [openAsk?.requestId]);

  // The shared feed owns loading, retry and paging. Only a draft has no view.
  const isNewChat = !sessionFeed && !openAsk && !openAsyncAsks.length && !pendingApproval;

  // Codex-style inline approvals: when an approval is pending, drop
  // the full ApprovalCard at the tail of the chat stream so it scrolls
  // with the conversation. A compact sticky bar appears above the
  // composer only when the inline card scrolls out of the viewport.
  const inlineApprovalRef = useRef<HTMLDivElement>(null);
  const [inlineApprovalVisible, setInlineApprovalVisible] = useState(true);
  // Bumped on each user send so the session view snaps to the
  // bottom + re-arms follow — the user always sees their own message, even if
  // they had scrolled up to read history.
  const [sendEpoch, setSendEpoch] = useState(0);
  useEffect(() => {
    if (!pendingApproval) {
      setInlineApprovalVisible(true);
      return;
    }
    const el = inlineApprovalRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => setInlineApprovalVisible(entry.isIntersecting),
      { root: el.closest(".stream") ?? undefined, threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [pendingApproval?.requestId]);

  const inlineApproval =
    pendingApproval && onApprovalDecide ? (
      <div
        ref={inlineApprovalRef}
        className="mx-4 my-2"
        data-request-id={pendingApproval.requestId}
      >
        <ApprovalCard
          key={`${pendingApproval.requestId}:${approvalEpoch}`}
          envelope={pendingApproval}
          onDecide={onApprovalDecide}
          allowScopes={localRuntime}
        />
      </div>
    ) : null;
  const linkReadOutcomes = useMemo(
    () =>
      new Map(
        linkIntents
          .filter((intent) => intent.bucket === sendBucket && intent.cwd === conversationRoot)
          .map((intent) => [intent, chatLinkReadOutcome(intent, linkEvidence)]),
      ),
    [linkIntents, linkEvidence, sendBucket, conversationRoot],
  );
  useEffect(() => {
    const consumed = new Set(
      [...linkReadOutcomes]
        .filter(([, outcome]) => outcome === "succeeded")
        .map(([intent]) => intent),
    );
    setLinkIntents((previous) => {
      let changed = false;
      const next = previous.flatMap((intent) => {
        if (consumed.has(intent)) {
          if (intent.mcpRequest) resolvedMcpRequests.current.add(mcpRequestKey(intent));
          changed = true;
          return [];
        }
        return [intent];
      });
      for (const source of linkProvenance.current) {
        if (source.bucket !== sendBucket || source.cwd !== conversationRoot) continue;
        const request = chatLinkRequiredMcpRequest(source, linkEvidence);
        if (!request) continue;
        const candidate = { ...source, backend: "mcp" as const, mcpRequest: request };
        if (resolvedMcpRequests.current.has(mcpRequestKey(candidate))) continue;
        const existing = next.findIndex(
          (intent) =>
            intent.bucket === source.bucket &&
            intent.cwd === source.cwd &&
            intent.clientMessageId === source.clientMessageId &&
            intent.resourceId === source.resourceId,
        );
        if (existing !== -1 && next[existing].mcpRequest?.toolCallId === request.toolCallId)
          continue;
        if (existing !== -1) next.splice(existing, 1, candidate);
        else next.push(candidate);
        changed = true;
      }
      return changed ? next : previous;
    });
  }, [linkReadOutcomes, sendBucket, conversationRoot, linkEvidence]);
  const visibleLinkIntents = linkIntents.filter(
    (intent) =>
      intent.bucket === sendBucket &&
      intent.cwd === conversationRoot &&
      linkReadOutcomes.get(intent) !== "succeeded" &&
      linkEvidence.some(
        (message) =>
          message.kind === "user" &&
          // Queued human submissions are echoed as injected steering messages too. The
          // local registry supplies the URL; an echo only confirms this exact submit ID.
          message.clientMessageId === intent.clientMessageId,
      ),
  );
  const chatLinkResources =
    onReadLinkResource && visibleLinkIntents.length > 0 ? (
      <ChatLinkResources
        key={`${sendBucket}:${conversationRoot}:${deliveryEpoch}`}
        intents={visibleLinkIntents}
        busy={busy || compacting || composerDisabled}
        onRead={onReadLinkResource}
        onConsumed={consumeLinkIntent}
        onResumeConnectionChange={setLinkResumeConnection}
        readFailed={(intent) => linkReadOutcomes.get(intent) === "failed"}
        readBusy={(intent) => linkReadOutcomes.get(intent) === "in-progress"}
      />
    ) : null;

  // Without an open conversation there is no stream to carry the inline card.
  const showStickyApproval =
    !!pendingApproval && !!onApprovalDecide && (!sessionFeed || !inlineApprovalVisible);
  // Keep the composer bound while the request exists. Tying this mode to
  // inline visibility makes its resizing feed back into IntersectionObserver.
  // Only Main can attest to a waiting handoff. An external tool's transcript
  // may contain a receipt as plain text, or the original step may be off-page.
  const handoffs =
    localRuntime && variant === "main" && sessionFeed && engineSessionId
      ? browserTakeovers?.filter((row) => row.sessionId === engineSessionId)
      : undefined;
  const hasQuestions = !!openAsk || openAsyncAsks.length > 0 || !!handoffs?.length;
  const hasPendingApproval = !!pendingApproval && !!onApprovalDecide;
  const hasPendingInteraction = hasQuestions || hasPendingApproval;
  useLayoutEffect(() => {
    if (!hasQuestions || contextSelectionOpen) return;
    const pane = questionComposerRef.current?.closest<HTMLElement>("[data-chat-variant]");
    if (!pane) return;
    // Bound the question body by its actual pane, including short side docks.
    // This changes a CSS limit only; it never resizes or focuses the textarea.
    const measure = () => pane.style.setProperty("--cs-chat-pane-height", `${pane.clientHeight}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [hasQuestions, contextSelectionOpen, variant, isNewChat]);
  useEffect(() => {
    if (
      (!hasPendingInteraction && variant !== "main") ||
      contextSelectionOpen ||
      typeof ResizeObserver === "undefined"
    )
      return;
    const newChatScroller =
      questionComposerRef.current?.closest<HTMLDivElement>(".cs-new-chat") ?? null;
    const scrollers = [
      stickyQuestionRef.current,
      questionDockRef.current,
      questionComposerRef.current?.querySelector<HTMLDivElement>(".cs-chat-composer"),
      questionComposerRef.current,
      newChatScroller,
    ].filter((element): element is HTMLDivElement => element !== null);
    const ensureFocusedVisible = (): void => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement)) return;
      // New chats nest the composer inside the welcome scroller. Align the
      // focused control from the inner scroller out so neither clips it.
      for (const scroller of scrollers) {
        if (!scroller.contains(focused)) continue;
        const bounds = scroller.getBoundingClientRect();
        const target = focused.getBoundingClientRect();
        if (bounds.height <= 0) continue;
        // A long textarea may fill the entire visible slice. Keep that slice;
        // smaller controls need to remain fully visible after a dock resize.
        if (
          target.height > bounds.height &&
          target.top < bounds.bottom &&
          target.bottom > bounds.top
        )
          continue;
        if (target.top < bounds.top) scroller.scrollTop += target.top - bounds.top;
        else if (target.bottom > bounds.bottom) scroller.scrollTop += target.bottom - bounds.bottom;
      }
    };
    const observer = new ResizeObserver(ensureFocusedVisible);
    scrollers.forEach((element) => {
      observer.observe(element);
      // Portaled menus may restore focus after the resize observer has run.
      element.addEventListener("focusin", ensureFocusedVisible);
    });
    // Queue or draft growth can move a focused action without changing the
    // already bounded scroller's size. Observe its content as well.
    const composer = questionComposerRef.current?.querySelector(".cs-chat-composer");
    if (composer) observer.observe(composer);
    ensureFocusedVisible();
    return () => {
      observer.disconnect();
      scrollers.forEach((element) => element.removeEventListener("focusin", ensureFocusedVisible));
    };
  }, [
    hasPendingInteraction,
    openAsk?.requestId,
    showStickyApproval,
    pendingApproval?.requestId,
    contextSelectionOpen,
    variant,
    isNewChat,
    queuedInputItems.length,
  ]);

  // Drop handlers live on the whole chat surface, not just the composer.
  // Users drag a screenshot into the window expecting it to "land" — having
  // to aim at a 50px-tall composer is annoying. The composer still gets a
  // visual highlight via the same `dragOver` state, but the actual catcher
  // is the chat root. We DON'T pull this up to App because then Sidebar
  // drops (e.g. dragging a project folder onto the sidebar) would silently
  // become image attachments.
  // A drag is acceptable if it's an OS file drop OR an internal file-panel
  // image drag (carries our custom path MIME — TODO 2.1).
  const dragHasAcceptable = (dt: DataTransfer | null): boolean => {
    if (composerDisabled) return false;
    if (!dt) return false;
    if (Array.from(dt.items ?? []).some((it) => it.kind === "file")) return true;
    return localRuntime && Array.from(dt.types ?? []).includes(CODESHELL_PATH_DND_MIME);
  };
  const onChatDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (dragHasAcceptable(e.dataTransfer)) {
      e.preventDefault();
      setDragOver(true);
    }
  };
  const onChatDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (dragHasAcceptable(e.dataTransfer)) {
      e.preventDefault();
    }
  };
  const onChatDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    // Only kill the highlight when the cursor exits the chat surface
    // entirely — sub-element transitions fire dragleave/dragenter pairs
    // that we don't want to interpret as "left, then re-entered".
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) setDragOver(false);
  };
  const onChatDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    // Internal file-panel drag. Image → native image attachment; everything
    // else → a literal local-path reference, matching desktop/CLI semantics.
    const draggedPath = e.dataTransfer?.getData(CODESHELL_PATH_DND_MIME);
    if (draggedPath && localRuntime) {
      if (classifyPath(draggedPath) === "image") {
        void attachDroppedImagePath(draggedPath);
      } else {
        addLocalFilePaths([draggedPath], "file-panel");
      }
      return;
    }
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    void acceptComposerFiles(files, "os-drop");
  };

  // Keep the textarea at a stable position across navigation modes. Only
  // move the attachment and mention buttons ahead of it in the Bot tab order.
  const attachmentTools = (
    <>
      {variant !== "pet" && (localRuntime || onSelectRemoteFiles) && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 text-muted-foreground"
          aria-label={t("chat.composer.addFile")}
          title={
            activeSupportsVision
              ? t("chat.composer.addFileTitle")
              : t("chat.composer.addFileNoVisionTitle")
          }
          onClick={() => fileInputRef.current?.click()}
          disabled={composerDisabled || busy || expandingPluginCommand}
        >
          <Paperclip size={14} />
        </Button>
      )}
      {teamChat?.canMention && teamChat.recipients.length > 0 && !inputDisabled && (
        <TeamMentionPicker
          key={JSON.stringify([teamChat.lead.sessionId, ...teamChat.recipients.map((m) => m.sessionId)])}
          chat={teamChat}
          selection={recipients}
          draft={draft}
          onChange={editRecipients}
        />
      )}
    </>
  );
  const hasContent =
    !!draft.trim() ||
    attachments.length > 0 ||
    localFilePaths.length > 0 ||
    anchors.length > 0 ||
    remoteFiles.length > 0;
  const queueFollowUp = !!bot && busy && !!onQueueInput && hasContent;
  const sendLabel = t(
    compacting || (queueFollowUp && (!goalQuestionOpen || goalQuestion?.parked))
      ? "chat.composer.queueAfterCompact"
      : "chat.composer.send",
  );

  return (
    <div
      className={
        "relative flex h-full min-w-0 max-w-full flex-col overflow-hidden" +
        (dragOver ? " ring-2 ring-inset ring-primary/40" : "")
      }
      data-bot-chat={bot ? (teamChat?.active.lead ? "group" : "direct") : undefined}
      data-mode={isNewChat ? "new" : "active"}
      data-chat-variant={variant}
      data-queued-input={queuedInputItems.length > 0 ? "true" : undefined}
      data-pending-interaction={!contextSelectionOpen && hasPendingInteraction ? "true" : undefined}
      data-pending-approval={!contextSelectionOpen && hasPendingApproval ? "true" : undefined}
      data-theme-surface={variant === "main" ? "chat" : undefined}
      onDragEnter={onChatDragEnter}
      onDragOver={onChatDragOver}
      onDragLeave={onChatDragLeave}
      onDrop={onChatDrop}
    >
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-[60] flex items-center justify-center bg-background/80 backdrop-blur-[1px]">
          <div className="flex items-center gap-2 rounded-2xl border border-primary/30 bg-background px-4 py-3 text-sm font-medium text-primary shadow-lg">
            <FileText size={17} aria-hidden="true" />
            {t("chat.composer.dropFiles")}
          </div>
        </div>
      )}
      {/*
        In new-chat mode the stream is empty; skip it so its flex-1 doesn't
        eat the vertical space and push the welcome + composer to the bottom.
        The welcome block below owns the flex-1 and centers itself instead.
      */}
      {outputHistoryRecovery}
      {sessionFeed?.(
        sendEpoch,
        <>
          {inlineApproval}
          {chatLinkResources}
        </>,
        {
          onExtendGoal,
          contextSelection:
            localRuntime && onContextPackageCreated
              ? {
                  request: contextSelectionRequest,
                  busy,
                  onCreated: onContextPackageCreated,
                  onChange: setContextSelectionOpen,
                  onSummarize: onSummarizeToNewSession,
                  handoffCharLimit,
                }
              : undefined,
          onAttachment: historyAttachment.onAttachment,
          thumbnail: historyAttachment.thumbnail,
          onApproval: pendingApproval
            ? ({ request }) => {
                if (request.requestId !== pendingApproval.requestId) return;
                inlineApprovalRef.current?.querySelector<HTMLElement>("button:enabled")?.focus();
              }
            : undefined,
          onQuestion: hasQuestions
            ? ({ request }) => {
                const dock = questionDockRef.current;
                const card = Array.from(
                  dock?.querySelectorAll<HTMLElement>("[data-question-request]") ?? [],
                ).find((el) => el.dataset.questionRequest === request.requestId);
                card
                  ?.querySelector<HTMLElement>("textarea:enabled, input:enabled, button:enabled")
                  ?.focus();
              }
            : undefined,
        },
      )}

      {!contextSelectionOpen && showStickyApproval && (
        <div ref={stickyQuestionRef} className="cs-chat-sticky w-full min-w-0">
          {showStickyApproval && pendingApproval && onApprovalDecide && (
            <div className="px-4">
              <ApprovalCard
                key={`${pendingApproval.requestId}:${approvalEpoch}`}
                envelope={pendingApproval}
                onDecide={onApprovalDecide}
                allowScopes={localRuntime}
              />
            </div>
          )}
        </div>
      )}

      {!contextSelectionOpen && writerNotice && (
        <div className="shrink-0 px-4 py-2">{writerNotice}</div>
      )}

      {/* Main/pet drafts center their welcome and composer together. Quick chat
          keeps its composer at the bottom, with a separately scrolling welcome
          so a short side panel can still reach every input control. */}
      <div
        className={
          contextSelectionOpen
            ? "hidden"
            : isNewChat
              ? cn(
                  "flex min-w-0 max-w-full flex-1 flex-col items-center",
                  variant === "main"
                    ? "cs-new-chat px-4"
                    : variant === "quickChat"
                      ? "min-h-0"
                      : "justify-center px-4",
                )
              : "contents"
        }
      >
        {isNewChat && welcomeNode && (
          <div
            className={
              variant === "quickChat"
                ? "cs-quick-chat-welcome flex min-h-0 w-full min-w-0 flex-1 flex-col items-center overflow-y-auto px-5"
                : "mb-2 flex w-full min-w-0 shrink-0 flex-col items-center"
            }
          >
            {welcomeNode}
          </div>
        )}

        {/* shrink-0: the composer is a flex sibling of the message stream; without
            this it has the default flex-shrink:1 and the stream squeezes it
            smaller on every re-layout (session switch with the dock open),
            collapsing the input row by row. Pinning shrink to 0 keeps it at its
            content height regardless of how tall the stream gets. */}
        <div
          ref={questionComposerRef}
          className={cn(
            "cs-chat-composer-wrap",
            hasQuestions && "cs-chat-composer-with-questions",
            variant === "quickChat"
              ? "cs-quick-chat-composer-wrap w-full min-w-0 shrink-0 p-3"
              : isNewChat
                ? "w-full min-w-0 max-w-2xl shrink-0 p-3"
                : cn(
                    "min-w-0 shrink-0 px-4 py-3",
                    // The same column as the messages above.
                    variant === "main" ? "mx-auto w-full max-w-4xl" : "max-w-full",
                  ),
          )}
        >
          {hasQuestions && (
            <div ref={questionDockRef} className="cs-chat-question-dock">
              {handoffs?.map(({ sessionId, id, reason }) => (
                <BrowserTakeoverCard
                  key={JSON.stringify([sessionId, id])}
                  sessionId={sessionId}
                  receipt={{ id, reason, state: "waiting", title: "", url: "" }}
                />
              ))}
              {[...(openAsk ? [openAsk] : []), ...openAsyncAsks].map((question) => (
                <div
                  className="contents"
                  key={question.requestId}
                  data-question-request={question.requestId}
                >
                  <AskUserMessageView
                    embedded
                    message={question}
                    onAnswer={answerQuestion}
                    onKeepWaiting={
                      question.engineSessionId && question.source !== "external-runtime"
                        ? (onKeepWaitingQuestion ?? keepWaitingOnQuestion)
                        : undefined
                    }
                  />
                </div>
              ))}
            </div>
          )}
          {(compacting || autoCompacting) && (
            <div
              role="status"
              className="mx-auto flex w-full items-center gap-3 px-3 py-2 text-xs text-muted-foreground"
            >
              <span aria-hidden="true" className="h-px flex-1 bg-border" />
              <Loader2 aria-hidden="true" size={13} className="motion-safe:animate-spin" />
              {t("chat.composer.compacting")}
              <span aria-hidden="true" className="h-px flex-1 bg-border" />
            </div>
          )}
          {/* Show ALL queued items: guide drains the whole queue at once. */}
          <QueuedInputCard
            items={queuedInputItems}
            busy={busy}
            onGuide={onGuideQueuedInput}
            onClear={onClearQueuedInput}
            onRemove={onRemoveQueuedInput}
            onResend={onResendQueuedInput}
            onZoom={(items, index) => setZoomed({ items, index })}
          />
          {bot && goalEnabled && !activeGoal && (
            <div role="status" className="cs-bot-notice">
              {t("digitalHumans.bot.nextGoal")}
              {onShowSessionMode && (
                <button type="button" onClick={onShowSessionMode}>
                  {t("digitalHumans.bot.reviewSession")}
                </button>
              )}
            </div>
          )}
          {variant === "main" && activeGoal && (
            <GoalBar
              key={sendBucket ?? engineSessionId}
              goal={activeGoal}
              busy={busy}
              pending={goalPending}
              activity={goalActivity}
              onUpdate={onUpdateGoal}
              onPausedChange={onGoalPausedChange}
              onDelete={onDeleteGoal}
              sessionId={engineSessionId}
              cwd={conversationRoot}
              rootId={conversationRootId}
              rootStatus={conversationRootStatus}
              replyDisabled={inputDisabled || (busy && !questionKey)}
              replyQueued={
                !!openAsk &&
                goalQuestion?.detail?.level !== "consent" &&
                !goalQuestion?.detail?.questions?.length
              }
              pendingAnswer={pendingAnswer?.text}
              onCancelAnswer={onCancelGoalAnswer}
              replyFailed={
                failedGoalReply !== null && failedGoalReply === goalQuestionOf(activeGoal)?.text
              }
              onReply={(answer) => {
                const question = goalQuestionOf(activeGoal);
                if (inputDisabled || goalPending || pendingAnswer || !question) return;
                setFailedGoalReply(null);
                const sent = onSend(answer, {
                  ...(sendBucket ? { bucket: sendBucket } : {}),
                  ...rememberLinkSubmission(answer, sendBucket),
                  continueGoal: true,
                  goalReplyKey: questionKey,
                });
                if (sent === false) return;
                setSendEpoch((epoch) => epoch + 1);
                return sent;
              }}
            />
          )}
          {/*
            Drop is captured at the chat root so the user can drag a screenshot
            anywhere in the chat surface. The composer keeps the visual highlight
            to make the landing spot obvious, but no longer owns the handlers.
          */}
          <div
            className={
              // Keep the preferred desktop minimum within the main pane's real
              // width, including a new-chat column's extra padding. Keep this
              // card out of the container-query tree: putting
              // container-type on the textarea's ancestor has collapsed the
              // composer during session/dock reflow.
              "cs-chat-composer min-w-0 max-w-full border" +
              (variant === "quickChat"
                ? ""
                : variant === "main"
                  ? " sm:min-w-[min(300px,100%)]"
                  : " sm:min-w-[300px]") +
              (variant === "main" ? "" : " bg-card") +
              (variant === "pet" ? " rounded-xl p-2 shadow-sm" : "") +
              (dragOver ? " ring-2 ring-primary/40" : "")
            }
            data-theme-surface={variant === "main" ? "composer" : undefined}
            data-bot-composer={bot ? (teamChat?.active.lead ? "group" : "direct") : undefined}
          >
            {anchors.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {anchors.map((a) => (
                  <div
                    key={a.id}
                    className="flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-1 text-xs"
                    title={`${a.comment}\n${Object.entries(a.locator)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join("\n")}`}
                  >
                    <span className="shrink-0 text-muted-foreground">
                      {a.kind === "diff"
                        ? t("chat.anchors.diff")
                        : a.kind === "browser"
                          ? t("chat.anchors.browser")
                          : t("chat.anchors.file")}
                    </span>
                    <span className="truncate font-medium text-foreground">{a.label}</span>
                    {/* Page attribution for browser anchors — which page this was
                      circled on (圈选统一: feedback「不知道是哪一个页面的」). */}
                    {a.browser && (
                      <span className="truncate text-muted-foreground">
                        @ {pageAttribution(a.browser)}
                      </span>
                    )}
                    {a.comment && (
                      <span className="truncate text-muted-foreground">· {a.comment}</span>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-5 shrink-0 rounded-full text-muted-foreground hover:bg-background"
                      aria-label={t("chat.anchors.removeAria")}
                      onClick={() => onRemoveAnchor?.(a.id)}
                    >
                      <X size={11} />
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {localFilePaths.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2" data-local-path-attachments="true">
                {localFilePaths.map((path) => (
                  <div
                    key={path}
                    className="relative flex max-w-full items-center gap-2 rounded-md border bg-muted/40 py-1 pl-2 pr-7"
                    title={path}
                  >
                    <FileText size={16} className="shrink-0 text-primary" aria-hidden="true" />
                    <div className="flex min-w-0 max-w-[360px] flex-col">
                      <span className="truncate text-xs font-medium text-foreground">
                        {localFileBasename(path)}
                      </span>
                      {!bot && <span className="truncate text-[10px] text-muted-foreground">{path}</span>}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="absolute right-1 top-1 size-5 rounded-full bg-background/80 text-muted-foreground"
                      aria-label={t("chat.composer.removeFileAria", {
                        name: localFileBasename(path),
                      })}
                      onClick={() => removeLocalFilePath(path)}
                    >
                      <X size={11} />
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {attachments.map((a) => {
                  const index = previews.findIndex((entry) => entry.image === a);
                  return (
                    <div
                      className="group/att relative flex max-w-[220px] items-center gap-2 rounded-md border bg-muted/40 py-1 pl-1 pr-6"
                      key={a.id}
                      title={a.name}
                    >
                      {index >= 0 && (
                        <img
                          src={previews[index]!.src}
                          alt={a.name}
                          className="h-9 w-9 shrink-0 cursor-pointer rounded object-cover"
                          title={t("chat.composer.imageClickToZoom", {
                            name: a.name || t("chat.composer.imageFallbackName"),
                          })}
                          onClick={() =>
                            setZoomed({
                              items: previews.map(({ image: g, src }) => ({
                                src,
                                alt: g.name || t("chat.composer.imageFallbackName"),
                                name: g.name || undefined,
                              })),
                              index,
                            })
                          }
                        />
                      )}
                      <div className="flex min-w-0 flex-col">
                        <span className="truncate text-xs text-foreground" title={a.name}>
                          {a.name || t("chat.composer.imageFallbackName")}
                        </span>
                        <span className="text-[10px] tabular-nums text-muted-foreground">
                          {formatBytes(a.size)}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="absolute right-1 top-1 size-5 rounded-full bg-background/80 text-muted-foreground"
                        aria-label={t("chat.composer.removeImageAria", { name: a.name })}
                        onClick={() => removeAttachment(a.id)}
                      >
                        <X size={11} />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            {attachments.length > 0 && !activeSupportsVision && (
              <div className="mb-2 flex flex-col gap-1 rounded-md bg-status-warn/10 p-2 text-xs text-status-warn">
                <strong>{t("chat.composer.visionUnsupportedTitle")}</strong>
                <span>
                  {activeModel
                    ? t("chat.composer.visionUnsupportedWithModel", { label: activeModel.label })
                    : t("chat.composer.visionUnsupportedUnknown")}
                </span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto self-start p-0 text-status-warn"
                  onClick={() => {
                    setAttachments([]);
                    setAttachmentError(null);
                  }}
                >
                  {t("chat.composer.removeAllImages")}
                </Button>
              </div>
            )}
            {(sessionModelError || externalPolicyError) && (
              <p role="status" className="mb-2 text-xs text-status-warn">
                {sessionModelError ?? externalPolicyError}
                {bot && onShowSessionMode && (
                  <button className="ml-2 font-medium text-primary" type="button" onClick={onShowSessionMode}>
                    {t("digitalHumans.bot.reviewSession")}
                  </button>
                )}
              </p>
            )}
            {teamChat?.dispatchUnavailable && !sessionModelError && !externalPolicyError && (
              <p role="status" className="mb-2 text-xs text-status-warn">
                {t("digitalHumans.chat.delegationModel")}
              </p>
            )}
            {attachmentError && (
              <div className="mb-2 text-xs text-status-err">{attachmentError}</div>
            )}
            {visibleStagingRetry && (
              <div
                role="status"
                className="mb-2 flex items-center gap-2 text-xs text-status-warn"
                data-testid="attachment-staging-retry"
              >
                <span>
                  {t("chat.attachment.stagingPending", {
                    count: visibleStagingRetry.items.reduce(
                      (total, item) => total + item.files.length,
                      0,
                    ),
                  })}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  disabled={composerDisabled}
                  onClick={() => void retryStaging()}
                >
                  {t("chat.attachment.stagingRetry")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => {
                    setStagingRetry(null);
                    setAttachmentError(null);
                  }}
                >
                  {t("chat.attachment.stagingDiscard")}
                </Button>
              </div>
            )}

            {teamChat?.canMention && !composerDisabled && (
              <TeamRecipients
                chat={teamChat}
                selection={recipients}
                draft={draft}
                busy={busy || compacting}
                onChange={editRecipients}
              />
            )}
            {bot && <div className="cs-bot-tools">{attachmentTools}</div>}
            <div className={bot ? "relative cs-bot-field" : "relative"}>
              {mention && (
                <MentionPopover
                  members={teamChat?.canMention ? teamChat.recipients : undefined}
                  listboxId={suggestionListboxId}
                  anchorRef={textareaRef}
                  cwd={configurationAvailable ? conversationRoot : null}
                  rootId={configurationAvailable ? conversationRootId : null}
                  configurationTarget={pluginCommandTarget}
                  projectId={activeProjectId}
                  projectRoots={projects.find((project) => project.id === activeProjectId)?.roots}
                  query={mention.query}
                  selected={mentionSelected}
                  onPick={applyMentionPick}
                  onItemsChange={(items) => {
                    setMentionItems(items);
                    // Clamp selection if the list shrank under us.
                    setMentionSelected((s) =>
                      items.length === 0 ? 0 : Math.min(s, items.length - 1),
                    );
                  }}
                />
              )}
              {slash && (
                <ComposerSuggestions
                  id={suggestionListboxId}
                  anchorRef={textareaRef}
                  label={t("chat.slash.ariaLabel")}
                  selected={slashSelected}
                  items={slashItems}
                >
                  <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t("chat.slash.commands")}
                  </div>
                  {slashItems.length > 0 ? (
                    <ul role="presentation" className="space-y-0.5">
                      {slashItems.map((item, idx) => {
                        const active = idx === slashSelected;
                        return (
                          <li
                            key={item.name}
                            id={suggestionOptionId(suggestionListboxId, `slash:${item.name}`)}
                            className={cn(
                              "grid cursor-pointer grid-cols-[auto_1fr] gap-x-2 rounded-md px-2 py-1.5 text-sm",
                              active && "bg-accent text-accent-foreground",
                            )}
                            role="option"
                            aria-selected={active}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              if (item.kind === "plugin") completeSlashCommand(item);
                              else executeSlashCommand(item);
                            }}
                          >
                            {item.kind === "plugin" ? (
                              <Plug size={14} className="mt-0.5 text-muted-foreground" />
                            ) : (
                              <Archive size={14} className="mt-0.5 text-muted-foreground" />
                            )}
                            <span className="min-w-0 truncate font-medium">
                              {item.name}
                              {item.kind === "plugin" && item.argumentHint && (
                                <span className="ml-1 font-normal text-muted-foreground">
                                  {item.argumentHint}
                                </span>
                              )}
                            </span>
                            <span className="col-start-2 min-w-0 truncate text-xs text-muted-foreground">
                              {item.description}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <div className="px-2 py-3 text-sm text-muted-foreground">
                      {t("chat.slash.noMatch")}
                    </div>
                  )}
                </ComposerSuggestions>
              )}
              <Textarea
                ref={textareaRef}
                aria-label={t("chat.composer.inputLabel")}
                aria-autocomplete="list"
                aria-haspopup="listbox"
                value={draft}
                onBeforeInput={(e) => captureMentionEditSelection(e.currentTarget)}
                onCut={(e) => captureMentionEditSelection(e.currentTarget)}
                onChange={(e) => {
                  const value = e.target.value;
                  const selection = mentionEditSelection.current;
                  mentionEditSelection.current = null;
                  setMentionReferences((current) =>
                    reconcileMentionReferences(
                      reconcileMentionReferences(current, draft),
                      value,
                      selection?.draft === draft
                        ? {
                            start: selection.start,
                            end: selection.end,
                            caret: e.target.selectionStart ?? value.length,
                          }
                        : undefined,
                    ),
                  );
                  setDraft(value);
                  if (historyCursor !== -1) setHistoryCursor(-1);
                  const caret = e.target.selectionStart ?? value.length;
                  updateInlinePickers(value, caret);
                }}
                onKeyDown={handleKeyDown}
                onKeyUp={(e) => {
                  // Arrow / click moves can shift the caret without changing
                  // text; re-detect so the popover follows the caret.
                  if (
                    e.key === "ArrowLeft" ||
                    e.key === "ArrowRight" ||
                    e.key === "Home" ||
                    e.key === "End"
                  ) {
                    const ta = e.currentTarget;
                    const caret = ta.selectionStart ?? ta.value.length;
                    updateInlinePickers(ta.value, caret);
                  }
                }}
                onClick={(e) => {
                  const ta = e.currentTarget;
                  const caret = ta.selectionStart ?? ta.value.length;
                  updateInlinePickers(ta.value, caret);
                }}
                onBlur={() => {
                  // Delay so a mousedown pick on the popover still resolves.
                  setTimeout(() => {
                    // A pick or a quick return can restore focus before this
                    // callback runs. That old blur must not close a new query.
                    if (document.activeElement === textareaRef.current) return;
                    closeMention();
                    closeSlash();
                  }, 120);
                }}
                onCompositionStart={() => setIsComposing(true)}
                onCompositionEnd={() => setIsComposing(false)}
                onPaste={(e) => void handlePaste(e)}
                placeholder={placeholder}
                disabled={locked || expandingPluginCommand}
                rows={1}
                className={cn(
                  "max-h-[200px] w-full resize-none rounded-none border-0 bg-transparent px-2 py-1.5 text-sm leading-relaxed shadow-none placeholder:text-muted-foreground focus-visible:ring-0 disabled:opacity-60",
                  !bot && isNewChat && variant === "main"
                    ? "min-h-[72px]"
                    : variant === "quickChat"
                      ? "min-h-[60px]"
                      : "min-h-[36px]",
                )}
              />
            </div>

            {remoteFiles.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2" data-remote-uploads>
                {remoteFiles.map((file) => (
                  <span
                    key={file.id}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-xs"
                  >
                    <FileText size={12} /> <span className="truncate">{file.name}</span>
                    <span className="text-muted-foreground">{formatBytes(file.size)}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-5"
                      disabled={controlsDisabled}
                      aria-label={t("chat.composer.removeImageAria", { name: file.name })}
                      onClick={() => onRemoveRemoteFile?.(file.id)}
                    >
                      <X size={12} />
                    </Button>
                  </span>
                ))}
              </div>
            )}
            <Input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                if (e.target) e.target.value = "";
                void acceptComposerFiles(files, "picker");
              }}
            />

            <div
              className={
                bot ? "cs-bot-actions" : "@container/composer-controls mt-1 min-h-8 w-full min-w-0"
              }
            >
              <div
                className={cn(
                  "flex min-w-0 items-center justify-between gap-2",
                  variant === "quickChat" && "flex-wrap",
                )}
              >
                {!bot && (
                  <div className="flex min-w-0 items-center gap-1.5">
                    {attachmentTools}
                    {localRuntime && variant === "main" && (
                      <PermissionPill
                        value={permissionMode}
                        availableModes={scoped ? modelPolicy.permissionModes : undefined}
                        onChange={onPermissionChange}
                        disabled={controlsDisabled || (scoped && !runtimeCapabilities)}
                      />
                    )}
                    {localRuntime && variant === "main" && (!scoped || runtimeCapabilities === undefined || modelPolicy.supportsGoal) && (
                      <GoalToggle
                        enabled={goalEnabled}
                        onToggle={onGoalToggle}
                        disabled={controlsDisabled || (scoped && !runtimeCapabilities)}
                      />
                    )}
                    {localRuntime && variant === "main" && engineSessionId && (
                      <RunPermissionProfileButton
                        key={engineSessionId}
                        sessionId={engineSessionId}
                        busy={busy}
                      />
                    )}
                  </div>
                )}

                <div
                  className={cn(
                    "flex min-w-0 items-center justify-end gap-1.5",
                    variant === "quickChat" && "ml-auto",
                    bot && "cs-bot-buttons",
                  )}
                >
                  {!bot && variant === "main" && contextTokens !== undefined && (
                    <div data-composer-control="context-usage">
                      <ContextRing
                        used={contextTokens}
                        max={contextMax}
                        busy={busy}
                        singleTurnPromptTokens={singleTurnPromptTokens}
                        singleTurnCacheReadTokens={singleTurnCacheReadTokens}
                        singleTurnCacheCreationTokens={singleTurnCacheCreationTokens}
                        cumulativePromptTokens={cumulativePromptTokens}
                        cumulativeCacheReadTokens={cumulativeCacheReadTokens}
                        cumulativeCacheCreationTokens={cumulativeCacheCreationTokens}
                      />
                    </div>
                  )}
                  {!bot && variant !== "quickChat" && (
                    <ModelPill
                      activeKey={activeModelKey}
                      activeLabel={
                        runtimeCapabilities?.handoff
                          ? (activeModel?.label ??
                            modelOptions.find((o) => o.key === activeModelKey)?.label ??
                            activeModelKey ??
                            undefined)
                          : undefined
                      }
                      options={modelOptions}
                      onOpenChange={onModelPickerOpenChange}
                      onSelect={onModelChange}
                      menuActions={
                        variant === "main" &&
                        localRuntime &&
                        configurationAvailable &&
                        !("noRepo" in pluginCommandTarget) && (
                          <WorkspaceRuntimeVersionControls
                            key={draftOwner}
                            target={pluginCommandTarget}
                          />
                        )
                      }
                      disabled={controlsDisabled}
                    />
                  )}
                  {/* 语音输入(听写):点击录音 → 再点停止 → 转写填进输入框(不自动发)。
                    idle=Mic / recording=红色 Square 脉冲 / transcribing=spinner。 */}
                  {localRuntime && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn(
                        "size-8 shrink-0 disabled:cursor-not-allowed",
                        voiceState === "recording"
                          ? "border border-status-err/60 text-status-err"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      aria-label={t("chat.composer.voiceInput")}
                      title={
                        !sttAvailable && voiceState === "idle"
                          ? t("chat.composer.voiceNoProviderTitle")
                          : voiceState === "recording"
                            ? t("chat.composer.voiceRecording")
                            : voiceState === "transcribing"
                              ? t("chat.composer.voiceTranscribing")
                              : t("chat.composer.voiceInputTitle")
                      }
                      // Don't steal focus from the composer: a plain button click
                      // blurs the textarea, so during record→transcribe the keyboard
                      // can't reach it (the "录音时打不了字" bug). preventDefault on
                      // mousedown keeps focus in the textarea so the user can keep
                      // typing while dictating.
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={onVoiceClick}
                      // Disabled while transcribing, OR when no provider is configured
                      // (and not mid-recording — never block stopping an active take).
                      disabled={
                        voiceState === "transcribing" || (!sttAvailable && voiceState === "idle")
                      }
                    >
                      {voiceState === "recording" ? (
                        <Square size={14} className="animate-pulse fill-current" />
                      ) : voiceState === "transcribing" ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Mic size={14} />
                      )}
                    </Button>
                  )}
                  {!bot &&
                    busy &&
                    !goalQuestionOpen &&
                    (draft.trim() ||
                      localFilePaths.length > 0 ||
                      attachments.length > 0 ||
                      anchors.length > 0) &&
                    onForceSend && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 shrink-0 gap-1 rounded-full px-2.5 text-xs text-muted-foreground"
                        onClick={() => {
                          if (sessionModelError || externalPolicyError) return;
                          if (attachments.some((img) => !img.path)) {
                            setAttachmentError(t("chat.attachment.missingPath"));
                            return;
                          }
                          const withLocalFiles = buildMessageWithLocalFilePaths(
                            draft.trim(),
                            localFilePaths,
                            t("chat.composer.localFilePaths"),
                          );
                          const withAnchors = encodeAnchorsForWire(withLocalFiles, anchors);
                          const displayPayload = encodeAttachmentsForWire(withAnchors, attachments);
                          const runAttachments = [
                            ...toRunAttachments(attachments),
                            ...referencesForDraft(),
                          ];
                          onForceSend(withAnchors, {
                            ...(sendBucket ? { bucket: sendBucket } : {}),
                            ...(draftClientMessageId
                              ? { clientMessageId: draftClientMessageId }
                              : {}),
                            ...rememberLinkSubmission(
                              draft.trim(),
                              undefined,
                              draftClientMessageId,
                            ),
                            attachments: runAttachments,
                            displayText: displayPayload,
                          });
                          if (localRuntime && withLocalFiles && variant === "main") {
                            setHistory(pushHistory(activeProjectId, withLocalFiles));
                          }
                          setDraft("");
                          closeMention();
                          closeSlash();
                          setAttachments([]);
                          setInputReferences([]);
                          setMentionReferences({ draft: "", bindings: [] });
                          setLocalFilePaths([]);
                          setAttachmentError(null);
                          onClearAnchors?.();
                        }}
                        aria-label={t("chat.composer.guideAria")}
                        title={t("chat.composer.guideTitle")}
                      >
                        <CornerDownRight size={13} />
                        {t("chat.composer.guide")}
                      </Button>
                    )}
                  {busy && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 rounded-full border border-status-err/30 bg-status-err/10 text-status-err transition-all duration-150 hover:border-status-err hover:bg-status-err hover:text-white active:scale-95"
                      onClick={onStop}
                      aria-label={t("chat.composer.stop")}
                      title={t("chat.composer.stop")}
                    >
                      <Square size={14} fill="currentColor" />
                    </Button>
                  )}
                  {(!busy || queueFollowUp) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size={bot ? "sm" : "icon"}
                      className={
                        bot
                          ? "cs-bot-send"
                          : "size-8 shrink-0 rounded-xl border border-primary/30 bg-primary text-primary-foreground transition-colors duration-150 hover:border-primary hover:bg-primary/90 hover:text-primary-foreground active:scale-95 disabled:scale-100 disabled:border-border disabled:bg-muted disabled:text-muted-foreground/50"
                      }
                      onClick={submit}
                      disabled={
                        !hasContent ||
                        recipients?.blocked ||
                        (bot ? inputDisabled || isComposing : composerDisabled) ||
                        Boolean(sessionModelError || externalPolicyError) ||
                        (attachments.length > 0 && !activeSupportsVision)
                      }
                      aria-label={sendLabel}
                      title={compacting || queueFollowUp ? sendLabel : t("chat.composer.sendTitle")}
                    >
                      {bot ? t("chat.composer.send") : <ArrowUp size={16} />}
                    </Button>
                  )}
                </div>
              </div>
            </div>
            {queuedInputCount > 0 && queuedInputItems.length === 0 && (
              <div className="mt-1 text-xs text-muted-foreground">
                {t("chat.composer.cachedHint", { count: queuedInputCount })}
              </div>
            )}
          </div>

          {/* Bot already scopes chats in the project selector above its contacts.
            Project picker only appears for fresh conversations — once
            the session has any messages, switching project mid-chat
            would be confusing (cwd / context / engine sessionId are
            already tied to the existing project). Use the sidebar to
            jump projects after a session has started. */}
          {!bot && variant === "main" && localRuntime && isNewChat && !engineSessionId && (
            <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
              <ProjectPicker
                projects={projects}
                activeProjectId={activeProjectId}
                onSelect={onSelectProject}
                onAddProject={onAddProject}
                disabled={controlsDisabled}
              />
              <BranchPicker
                projectId={activeProjectId}
                cwd={conversationRoot}
                clean={repoStatus?.needsTrust ? null : repoStatus?.clean}
                needsTrust={repoStatus?.needsTrust}
                disabled={controlsDisabled}
              />
            </div>
          )}
          {isNewChat && variant === "main" && !engineSessionId && !bot && (
            <WelcomeSuggestions
              hasProject={activeProjectId !== null}
              disabled={inputDisabled}
              onSelect={(prompt) => {
                setDraft((current) => (current.trim() ? `${current}\n\n${prompt}` : prompt));
                setHistoryCursor(-1);
                closeMention();
                closeSlash();
                restoreCaret("end");
              }}
            />
          )}
        </div>
      </div>
      {sessionFeed && historyAttachment.view}
      {zoomed && (
        <Lightbox
          items={zoomed.items}
          index={zoomed.index}
          src={zoomed.items[zoomed.index]?.src ?? ""}
          alt={zoomed.items[zoomed.index]?.alt ?? t("chat.composer.imageFallbackName")}
          name={zoomed.items[zoomed.index]?.name}
          onClose={() => setZoomed(null)}
        />
      )}
    </div>
  );
}
