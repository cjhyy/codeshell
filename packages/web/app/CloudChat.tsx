import React from "react";
import type { AccountChatFeatureParams } from "../src/account/features.js";
import { initialChatState, reduceStream } from "../src/lib/streamReducer.js";
import { AccountWebError } from "./account-api.js";
import { useAccountSession } from "./AccountSessionProvider.js";
import { validProjectId } from "./api-context.js";
import { browserId } from "./auth.js";
import type { SessionDrafts } from "./drafts.js";
import type { CloudProjectTool } from "./CloudWorkbenchPage.js";
import { websitePlainChatSelected } from "./website-routes.js";
import { currentWorkbenchText, useWorkbenchLanguage } from "./workbench-i18n.js";
import {
  CloudModelButton,
  CloudModelDialog,
  cloudModelName,
  savedDeepSeekRecommendation,
  type CloudModel,
  type CloudModelDefaults,
} from "./CloudModelDialog.js";
import type { ConversationLink } from "./workbench-types.js";
import { Workbench } from "./Workbench.js";
import type { WorkbenchNavigation } from "./workbench-types.js";

interface Dialog {
  id: string;
  title: string;
  created: number;
  updated: number;
  model: string;
  turnCount: number;
}

interface Turn {
  id: string;
  seq: number;
  prompt: string;
  reply: string;
  sandboxUsed?: boolean;
  attachments?: Array<{ name: string; mime: string; size: number }>;
}

/** A composer attachment in the account chat wire format (UTF-8 text or base64 image). */
interface PendingFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  content: string;
}

interface PendingTurn {
  id: string;
  first: boolean;
  turnId: string;
  after: number;
  text: string;
  files: PendingFile[];
  calculation: boolean;
}

export interface CloudChatDrafts {
  pending: Map<string, PendingTurn>;
  drafts: SessionDrafts;
  files: Map<string, PendingFile[]>;
  unsavedId: string;
  /** Opaque history tokens of unsent drafts, by dialog id. */
  markers: Map<string, string>;
}

function fileSummary({ id, name, mime, size }: PendingFile) {
  return { id, name, mimeType: mime, size, path: name };
}

const TEXT_EXTENSIONS: Record<string, "text/plain" | "text/markdown"> = {
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
};

function attachmentMime(file: File, chat: AccountChatFeatureParams): string | undefined {
  // Media type parameters such as `;charset=utf-8` do not change the accepted format.
  const declared = file.type.split(";")[0]!.trim().toLowerCase();
  const known = [...chat.attachments.textTypes, ...chat.attachments.imageTypes] as string[];
  if (known.includes(declared)) return declared;
  if (declared && declared !== "application/octet-stream") return;
  const guess = TEXT_EXTENSIONS[file.name.split(".").pop()?.toLowerCase() ?? ""];
  return guess && (chat.attachments.textTypes as string[]).includes(guess) ? guess : undefined;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Checks a turn's files against the published limits and the current model; sizes are real bytes. */
function attachmentProblem(
  files: readonly PendingFile[],
  chat: AccountChatFeatureParams,
  provider: string | undefined,
): string | undefined {
  const limits = chat.attachments;
  if (files.length > limits.maxFiles)
    return currentWorkbenchText("cloudAttachmentLimit", { count: limits.maxFiles });
  let total = 0;
  for (const file of files) {
    const image = (limits.imageTypes as string[]).includes(file.mime);
    if (!image && !(limits.textTypes as string[]).includes(file.mime))
      return currentWorkbenchText("cloudFileFormat", { name: file.name });
    if (image && !(limits.imageProviders as string[]).includes(provider ?? ""))
      return currentWorkbenchText("cloudNoImages");
    total += file.size;
    if ((!image && file.size > limits.maxTextBytes) || total > limits.maxBytes)
      return currentWorkbenchText("cloudFileSize", { name: file.name });
  }
}

/** A server-confirmed stop ends the stream itself; past this bound the page releases it locally. */
const STOP_SETTLE_MS = 2_000;

const promptText = (prompt: string, files?: ReadonlyArray<{ name: string }>) =>
  [prompt, ...(files ?? []).map((file) => `📎 ${file.name}`)].filter(Boolean).join("\n");

function dialogSelection(taskMode: boolean, id: string | undefined, push = false) {
  const url = new URL(window.location.href);
  if (!websitePlainChatSelected(url) || (url.searchParams.get("target") === "tasks") !== taskMode)
    return;
  const key = taskMode ? "task" : "chat";
  if ((url.searchParams.get(key) ?? undefined) === id) return;
  if (id) url.searchParams.set(key, id);
  else url.searchParams.delete(key);
  const state = { ...window.history.state };
  delete state.websiteDraft;
  window.history[push ? "pushState" : "replaceState"](state, "", url);
}
const nothing = () => {};

interface CloudChatProps {
  /** Owned by the page: drafts and unconfirmed turns survive a remount. */
  storage: { chat: CloudChatDrafts; tasks: CloudChatDrafts };
  relatedConversations?: ConversationLink[];
  identity: string;
  taskMode: boolean;
  /** Published `cloud.chat` parameters; absent means plain JSON turns without attachments. */
  chatFeature?: AccountChatFeatureParams;
  loadChat?: boolean;
  visible?: boolean;
  onHiddenDraft?: (taskMode: boolean, pending: boolean) => void;
  chatEnabled: boolean;
  onConversation: (kind: "chat" | "tasks", id: string | null) => void;
  onComputers: () => void;
  onProjects?: (tool?: CloudProjectTool) => void;
  onAccountSettings: () => void;
  renderAccountControl: (navigation: WorkbenchNavigation) => React.ReactNode;
}

// Existing task links still use their original API. Both kinds share the sidebar,
// search and composer. New calculations stay on the current conversation.
export function CloudChat(props: CloudChatProps) {
  const [chats, setChats] = React.useState<Dialog[]>([]);
  const [tasks, setTasks] = React.useState<Dialog[]>([]);
  const dialogs = React.useMemo(
    () => [...chats, ...tasks].sort((a, b) => b.updated - a.updated),
    [chats, tasks],
  );
  const chat = useCloudConversation(props, false, dialogs, tasks, setChats, setTasks);
  const legacy = useCloudConversation(props, true, dialogs, tasks, setChats, setTasks);
  return props.taskMode ? legacy : chat;
}

function useCloudConversation(
  props: CloudChatProps,
  taskMode: boolean,
  dialogs: Dialog[],
  tasks: Dialog[],
  setChats: (dialogs: Dialog[]) => void,
  setTasks: (dialogs: Dialog[]) => void,
) {
  const storage = taskMode ? props.storage.tasks : props.storage.chat;
  const {
    identity,
    onHiddenDraft,
    onConversation,
    onComputers,
    onProjects,
    onAccountSettings,
    renderAccountControl,
    chatFeature,
  } = props;
  const visible = props.visible !== false && taskMode === props.taskMode;
  const loadChat = visible && props.loadChat !== false;
  const { request, requestStream, workspaceActive } = useAccountSession();
  const { translate } = useWorkbenchLanguage();
  // Cloud tasks keep the original JSON contract; only account chat streams and carries files.
  const chatCapability = taskMode ? undefined : chatFeature;
  const streaming = chatCapability?.streaming === true && requestStream !== undefined;
  const listPath = taskMode ? "/chat/tasks" : "/chat";
  const detailPath = taskMode ? "/chat/tasks" : "/chat/dialogs";
  const [inlineCalculation, setInlineCalculation] = React.useState(false);
  const [id, setId] = React.useState(storage.unsavedId);
  // An unconfirmed calculation has to be retried as one.
  const [calculation, setCalculation] = React.useState(
    () => storage.pending.get(id)?.calculation ?? false,
  );
  const selectedDialog = React.useRef(id);
  selectedDialog.current = id;
  const [history, setHistory] = React.useState<Turn[]>([]);
  const [draft, setDraft] = React.useState(() => storage.drafts.get(id).text);
  const [unreadable, setUnreadable] = React.useState(false);
  const selectedId = React.useRef<string | undefined>(undefined);
  const savedBehindDialog = React.useRef<string | undefined>(undefined);
  const [loading, setLoading] = React.useState(false);
  const [online, setOnline] = React.useState<boolean | null>(null);
  const [error, setError] = React.useState("");
  const [outgoing, setOutgoing] = React.useState<string>();
  const [streamed, setStreamed] = React.useState("");
  const [files, setFilesState] = React.useState<PendingFile[]>(() => storage.files.get(id) ?? []);
  const pendingFiles = React.useRef(storage.files);
  const setFiles = (dialog: string, next: PendingFile[]) => {
    if (next.length) pendingFiles.current.set(dialog, next);
    else pendingFiles.current.delete(dialog);
    setFilesState(next);
  };
  const [model, setModel] = React.useState<CloudModel | null>(null);
  const [modelDefaults, setModelDefaults] = React.useState<CloudModelDefaults>();
  const [modelOpen, setModelOpen] = React.useState(false);
  const [switchingModel, setSwitchingModel] = React.useState(false);
  const recommended = savedDeepSeekRecommendation(model, modelDefaults);
  const active = React.useRef<AbortController | null>(null);
  const activeTurn = React.useRef<string | undefined>(undefined);
  // One stop request per running turn. It stays set once the server confirms the stop.
  const stopping = React.useRef<{
    controller: AbortController;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const [stopNote, setStopNote] = React.useState<string>();
  const readingCount = React.useRef(0);
  const [reading, setReading] = React.useState(false);
  const lookup = React.useRef<AbortController | null>(null);
  const drafts = React.useRef(storage.drafts);
  const confirm = React.useCallback(
    (turn: PendingTurn) => {
      const id = turn.id;
      if (storage.pending.get(id) !== turn) return;
      storage.pending.delete(id);
      storage.markers.delete(id);
      if (storage.unsavedId === id) storage.unsavedId = browserId();
      if (storage.drafts.get(id).text === turn.text) {
        storage.drafts.setText(id, "");
        setDraft("");
      }
      const sent = new Set(turn.files.map((file) => file.id));
      const remaining = (storage.files.get(id) ?? []).filter((file) => !sent.has(file.id));
      if (remaining.length) storage.files.set(id, remaining);
      else storage.files.delete(id);
      setFilesState(remaining);
      setCalculation(false);
      // Confirmation can come from the POST or a history read after remount.
      // Either way the next draft now belongs to this saved dialog.
      selectedId.current = id;
      const url = new URL(window.location.href);
      if (
        url.pathname !== "/app" ||
        url.searchParams.has("overlay") ||
        !websitePlainChatSelected(url) ||
        (url.searchParams.get("target") === "tasks") !== taskMode
      )
        savedBehindDialog.current = id;
      dialogSelection(taskMode, id);
    },
    [storage, taskMode],
  );
  // Blank URLs have no server ID. An opaque marker lets Back and Forward
  // return to the right local draft without storing its contents in history.
  const draftMarkers = React.useRef(storage.markers);
  const hasContent = Boolean(draft || files.length);
  React.useLayoutEffect(() => {
    if (!loadChat || selectedId.current) return;
    const url = new URL(window.location.href);
    if (
      !/^\/app\/?$/.test(url.pathname) ||
      !websitePlainChatSelected(url) ||
      url.searchParams.has("overlay") ||
      url.searchParams.has(taskMode ? "task" : "chat") ||
      (url.searchParams.get("target") === "tasks") !== taskMode
    )
      return;
    const markers = draftMarkers.current;
    if (!hasContent) markers.delete(id);
    else if (!markers.has(id)) markers.set(id, browserId());
    const marker = markers.get(id);
    if (window.history.state?.websiteDraft === marker) return;
    const state = { ...window.history.state };
    if (marker) state.websiteDraft = marker;
    else delete state.websiteDraft;
    window.history.replaceState(state, "");
  }, [id, hasContent, loadChat, taskMode]);

  const refresh = React.useCallback(
    async (signal?: AbortSignal) => {
      try {
        const result = await request<{
          tasksAvailable?: boolean;
          inlineCalculation?: boolean;
          taskDialogs?: Dialog[];
          dialogs: Dialog[];
          model: string | null;
          modelDefaults?: CloudModelDefaults;
          provider: CloudModel["provider"] | null;
        }>(listPath, "GET", undefined, signal);
        if (signal?.aborted || !workspaceActive(identity)) return;
        setInlineCalculation(!taskMode && result.inlineCalculation === true);
        if (taskMode) setTasks(result.dialogs);
        else {
          setChats(result.dialogs);
          setTasks(result.taskDialogs ?? []);
        }
        setModelDefaults(result.modelDefaults);
        setModel(
          result.model && result.provider
            ? { model: result.model, provider: result.provider }
            : null,
        );
        setOnline(true);
        // Older servers have separate lists. Never require the chat permission
        // for a task-only account, or make a secondary list block the composer.
        const loadOther = taskMode
          ? props.chatEnabled
          : result.tasksAvailable && !result.taskDialogs;
        if (loadOther) {
          const other = await request<{ dialogs: Dialog[] }>(
            taskMode ? "/chat" : "/chat/tasks",
            "GET",
            undefined,
            signal,
          ).catch(() => undefined);
          if (other && !signal?.aborted && workspaceActive(identity)) {
            if (taskMode) setChats(other.dialogs);
            else setTasks(other.dialogs);
          }
        }
      } catch (cause) {
        if (signal?.aborted || !workspaceActive(identity)) return;
        setOnline(false);
        setError(cause instanceof Error ? cause.message : currentWorkbenchText("cloudOffline"));
      }
    },
    [identity, request, workspaceActive, listPath, taskMode, props.chatEnabled, setChats, setTasks],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    if (!loadChat) setModelOpen(false);
    else void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh, loadChat]);

  // Switching cloud views keeps each conversation and its in-flight request alive.
  React.useEffect(() => {
    return () => {
      active.current?.abort();
      lookup.current?.abort();
    };
  }, [identity]);

  const select = React.useCallback(
    async (
      next: string,
      saved: boolean,
      historyAction: "push" | "replace" | "restore" = "push",
    ) => {
      if (active.current) {
        if (historyAction !== "restore") return;
        active.current.abort();
        active.current = null;
        activeTurn.current = undefined;
        setStopNote(undefined);
        setOutgoing(undefined);
        setStreamed("");
      }
      lookup.current?.abort();
      if (historyAction !== "restore")
        dialogSelection(taskMode, saved ? next : undefined, historyAction === "push");
      savedBehindDialog.current = undefined;
      selectedId.current = saved ? next : undefined;
      if (!saved) storage.unsavedId = next;
      setUnreadable(false);
      const pending = storage.pending.get(next);
      setCalculation(pending?.calculation ?? false);
      setId(next);
      setDraft(drafts.current.get(next).text);
      setFilesState(pendingFiles.current.get(next) ?? []);
      setHistory([]);
      setError("");
      // A local draft can be a first turn whose POST reached the server.
      if (!saved && !pending) {
        setLoading(false);
        return;
      }
      const controller = new AbortController();
      lookup.current = controller;
      setLoading(true);
      try {
        const result = await request<{ turns: Turn[] }>(
          `${detailPath}/${encodeURIComponent(next)}`,
          "GET",
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setHistory(result.turns);
          const turn = storage.pending.get(next);
          if (turn && result.turns.some((item) => item.id === turn.turnId)) confirm(turn);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          // A new dialog can still be absent when its first POST was lost.
          if (
            !saved &&
            pending?.first &&
            cause instanceof AccountWebError &&
            cause.status === 404
          ) {
            return;
          }
          setUnreadable(true);
          setError(
            cause instanceof Error ? cause.message : currentWorkbenchText("cloudReadFailed"),
          );
        }
      } finally {
        if (lookup.current === controller) {
          lookup.current = null;
          setLoading(false);
        }
      }
    },
    [request, taskMode, detailPath, storage, confirm],
  );

  React.useEffect(() => {
    if (!loadChat) return;
    const resume = () => {
      const url = new URL(window.location.href);
      if (url.pathname !== "/app" && url.pathname !== "/app/") return;
      const target = url.searchParams.get("target");
      if (taskMode ? target !== "tasks" : target === "tasks" || !websitePlainChatSelected(url))
        return;
      let dialog = url.searchParams.get(taskMode ? "task" : "chat");
      if (
        !dialog &&
        savedBehindDialog.current &&
        savedBehindDialog.current === selectedId.current
      ) {
        dialog = savedBehindDialog.current;
        dialogSelection(taskMode, dialog);
      }
      if (!url.searchParams.has("overlay")) savedBehindDialog.current = undefined;
      // Both views stay mounted. A rejected or lost POST can leave the same
      // saved dialog stale on return. Never interrupt a request still in flight.
      const sameDialog = (dialog ?? undefined) === selectedId.current;
      const unconfirmed =
        sameDialog && !active.current && storage.pending.has(selectedDialog.current);
      if (sameDialog && !unconfirmed) return;
      if (validProjectId(dialog)) void select(dialog, true, "restore");
      else if (selectedId.current || unconfirmed) {
        const marker = window.history.state?.websiteDraft;
        const local = unconfirmed
          ? selectedDialog.current
          : ([...draftMarkers.current].find(([, token]) => token === marker)?.[0] ?? browserId());
        // Its first message may have arrived although this page never heard back.
        void select(local, false, "restore");
      }
    };
    resume();
    window.addEventListener("popstate", resume);
    return () => window.removeEventListener("popstate", resume);
  }, [select, taskMode, loadChat]);

  const applyRecommendation = async () => {
    if (!model || !recommended || switchingModel || active.current || !workspaceActive(identity))
      return;
    setSwitchingModel(true);
    setError("");
    try {
      const saved = await request<CloudModel>("/chat/model", "PUT", {
        ...recommended,
        expectedModel: model.model,
      });
      if (workspaceActive(identity)) setModel(saved);
    } catch (cause) {
      if (!workspaceActive(identity)) return;
      setError(cause instanceof Error ? cause.message : translate("cloudSaveModelFailed"));
      if ((cause as { code?: string } | null)?.code === "chat_model_changed") await refresh();
    } finally {
      setSwitchingModel(false);
    }
  };

  const send = () => {
    if (
      switchingModel ||
      (!draft.trim() && !files.length) ||
      active.current ||
      readingCount.current > 0 ||
      loading ||
      unreadable ||
      !online ||
      !workspaceActive(identity)
    )
      return false;
    if (!model) {
      setModelOpen(true);
      return false;
    }
    const sentFiles = files;
    // The model or the published limits may have changed since the files were added.
    const problem = chatCapability
      ? attachmentProblem(sentFiles, chatCapability, model.provider)
      : sentFiles.length
        ? currentWorkbenchText("cloudUnsupportedFiles")
        : undefined;
    if (problem) {
      setError(problem);
      return false;
    }
    const controller = new AbortController();
    active.current = controller;
    setOutgoing(promptText(draft, sentFiles));
    setStreamed("");
    setError("");
    const prior = storage.pending.get(id);
    const sameFiles = (left: PendingFile[], right: PendingFile[]) =>
      left.length === right.length && left.every((file, index) => file === right[index]);
    const turn =
      prior?.id === id &&
      prior.text === draft &&
      // A changed history proves this unconfirmed turn can no longer land:
      // the server accepts it only directly after the length it was sent with.
      prior.after === history.length &&
      prior.calculation === (calculation && inlineCalculation) &&
      sameFiles(prior.files, sentFiles)
        ? prior
        : {
            id,
            first: selectedId.current === undefined,
            turnId: browserId(),
            after: history.length,
            text: draft,
            files: sentFiles,
            calculation: calculation && inlineCalculation,
          };
    storage.pending.set(id, turn);
    activeTurn.current = turn.turnId;
    const path = `${detailPath}/${encodeURIComponent(id)}`;
    const body = {
      turnId: turn.turnId,
      after: turn.after,
      text: turn.text,
      ...(turn.calculation ? { calculation: true } : {}),
      ...(turn.files.length
        ? {
            attachments: turn.files.map(({ name, mime, content }) => ({ name, mime, content })),
          }
        : {}),
    };
    const previous = history;
    const submitted = streaming
      ? requestStream!<{ turn?: Turn; turns?: Turn[] }>(
          path,
          body,
          (event, data) => {
            const text = (data as { text?: unknown } | null)?.text;
            if (event === "delta" && typeof text === "string" && active.current === controller)
              setStreamed((value) => value + text);
          },
          controller.signal,
        ).then((result) => {
          // A server that answers with the plain JSON conversation remains compatible.
          if (Array.isArray(result?.turns)) return { turns: result.turns };
          if (!result?.turn) throw new Error(currentWorkbenchText("cloudMessagePending"));
          return { turns: [...previous, result.turn] };
        })
      : request<{ turns: Turn[] }>(path, "POST", body, controller.signal);
    void submitted
      .then((result) => {
        if (controller.signal.aborted || !workspaceActive(identity)) return;
        setHistory(result.turns);
        confirm(turn);
        void refresh(controller.signal);
      })
      .catch((cause) => {
        // The cancellation this page asked for is the expected outcome, not a failure.
        const requested =
          stopping.current?.controller === controller &&
          (cause as { code?: unknown } | null)?.code === "chat_cancelled";
        if (!controller.signal.aborted && !requested && workspaceActive(identity))
          setError(
            cause instanceof Error ? cause.message : currentWorkbenchText("cloudMessagePending"),
          );
      })
      .finally(() => {
        if (stopping.current?.controller === controller) {
          clearTimeout(stopping.current.timer);
          stopping.current = null;
          setStopNote(undefined);
        }
        if (active.current === controller) {
          active.current = null;
          activeTurn.current = undefined;
          setStopNote(undefined);
          setOutgoing(undefined);
          setStreamed("");
        }
      });
    return true;
  };

  /**
   * Stop asks the server first. Only its confirmation, or the stream's own terminal event,
   * ends the turn here; a rejected or unreachable stop leaves the reply running.
   */
  const stop = () => {
    const controller = active.current;
    const turnId = activeTurn.current;
    if (!controller) return;
    if (!chatCapability?.stop || !turnId) {
      controller.abort();
      return;
    }
    if (stopping.current?.controller === controller) return;
    const attempt: NonNullable<typeof stopping.current> = { controller };
    stopping.current = attempt;
    setStopNote(currentWorkbenchText("cloudStopping"));
    const current = () => stopping.current === attempt && active.current === controller;
    void request<{ stopped?: unknown }>(`${detailPath}/${encodeURIComponent(id)}/stop`, "POST", {
      turnId,
    }).then(
      (result) => {
        if (!current()) return;
        if (result?.stopped === true) {
          attempt.timer = setTimeout(() => {
            if (current()) controller.abort();
          }, STOP_SETTLE_MS);
          return;
        }
        stopping.current = null;
        setStopNote(currentWorkbenchText("cloudAlreadyStopped"));
      },
      () => {
        if (!current()) return;
        stopping.current = null;
        setStopNote(currentWorkbenchText("cloudStopFailed"));
      },
    );
  };

  const addFiles = async (list: FileList | null) => {
    const chat = chatCapability;
    if (!chat || !list?.length) return;
    const dialog = id;
    const report = (message: string) => {
      if (dialog === selectedDialog.current) setError(message);
    };
    readingCount.current++;
    setReading(true);
    try {
      for (const file of Array.from(list)) {
        const mime = attachmentMime(file, chat);
        if (!mime) {
          report(currentWorkbenchText("cloudFileFormat", { name: file.name }));
          continue;
        }
        const image = (chat.attachments.imageTypes as string[]).includes(mime);
        const before = pendingFiles.current.get(dialog) ?? [];
        // Cheap checks before reading; the real byte size is checked again afterwards.
        const early = attachmentProblem(
          [...before, { id: "", name: file.name, mime, size: image ? file.size : 0, content: "" }],
          chat,
          model?.provider,
        );
        if (early || (!image && file.size > chat.attachments.maxTextBytes)) {
          report(early ?? currentWorkbenchText("cloudFileSize", { name: file.name }));
          if (before.length >= chat.attachments.maxFiles) break;
          continue;
        }
        let content: string;
        let size: number;
        try {
          if (image) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            content = base64(bytes);
            size = bytes.length;
          } else {
            content = await file.text();
            size = new TextEncoder().encode(content).length;
          }
        } catch {
          report(currentWorkbenchText("cloudFileRead", { name: file.name }));
          continue;
        }
        // Merge into the list as it is now: files removed or sent meanwhile stay gone.
        const latest = pendingFiles.current.get(dialog) ?? [];
        const next = [...latest, { id: browserId(), name: file.name, mime, size, content }];
        const problem = attachmentProblem(next, chat, model?.provider);
        if (problem) {
          report(problem);
          continue;
        }
        if (dialog === selectedDialog.current) setFiles(dialog, next);
        else pendingFiles.current.set(dialog, next);
      }
    } finally {
      if (--readingCount.current === 0) setReading(false);
    }
  };

  const current = dialogs.find((dialog) => dialog.id === id);
  const removeDialog = async () => {
    if (!current || active.current || !window.confirm(translate("cloudConfirmDeleteChat"))) return;
    try {
      await request(`${detailPath}/${encodeURIComponent(id)}`, "DELETE", {});
      drafts.current.setText(id, "");
      pendingFiles.current.delete(id);
      await select(browserId(), false, "replace");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : currentWorkbenchText("cloudDeleteFailed"));
    }
  };

  const chat = React.useMemo(() => {
    let next = initialChatState();
    const event = (type: string, text?: string) => {
      next = reduceStream(next, {
        method: "agent/streamEvent",
        params: { sessionId: id, event: { type, ...(text !== undefined ? { text } : {}) } },
      });
    };
    for (const turn of history) {
      event("user_message", promptText(turn.prompt, turn.attachments));
      event("stream_request_start");
      event("text_delta", turn.reply);
      event("turn_complete");
    }
    if (outgoing) {
      event("user_message", outgoing);
      event("stream_request_start");
      if (streamed) event("text_delta", streamed);
    }
    return next;
  }, [id, history, outgoing, streamed]);

  const unsent = new Map(drafts.current.unsent().map((entry) => [entry.sessionId, entry.draft]));
  for (const [dialog, attachments] of pendingFiles.current) {
    unsent.set(dialog, { ...drafts.current.get(dialog), files: attachments.map(fileSummary) });
  }
  const hiddenDraft = !visible && (unsent.size > 0 || reading);
  React.useLayoutEffect(() => {
    if (!hiddenDraft) return;
    onHiddenDraft?.(taskMode, true);
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      onHiddenDraft?.(taskMode, false);
      window.removeEventListener("beforeunload", warn);
    };
  }, [hiddenDraft, taskMode, onHiddenDraft]);
  if (!visible) return null;
  return (
    <>
      <Workbench
        showConnectionStatus={loadChat}
        onComputers={onComputers}
        onBackToProjects={onProjects}
        onAccountSettings={onAccountSettings}
        renderAccountControl={renderAccountControl}
        controller={{
          host: "cloud-chat",
          relatedConversations: props.relatedConversations,
          workspaceApi: false,
          connection: online === null ? "connecting" : online ? "open" : "closed",
          retryConnection: () => void refresh(),
          activeId: id,
          panelSessionId: undefined,
          chat,
          sessions: dialogs.map((dialog) => ({
            sessionId: dialog.id,
            title: dialog.title,
            cwd: "",
            startedAt: dialog.created,
            lastActiveAt: dialog.updated,
            model: dialog.model,
            status: "completed",
            turnCount: dialog.turnCount,
          })),
          workspaceCwd: null,
          workspaceName: translate("cloud"),
          workspaceKey: "cloud-chat",
          title: current?.title || translate("newConversation"),
          configuration: null,
          configurationVersion: 0,
          sessionsVersion: 0,
          draft,
          files: files.map(fileSummary),
          uploading: reading,
          uploadBusy: reading,
          sendBlockedReason: switchingModel ? translate("cloudModelSaving") : stopNote,
          hasUnsent: unsent.size > 0,
          uncertain: false,
          running: outgoing !== undefined,
          localDrafts: [...unsent]
            .filter(([sessionId]) => !dialogs.some((dialog) => dialog.id === sessionId))
            .map(([sessionId, pending]) => ({ sessionId, draft: pending })),
          approvals: [],
          approvalCount: () => 0,
          approvalContent: null,
          chatControls: current ? (
            <div className="cloud-dialog-actions">
              {history.some((turn) => turn.sandboxUsed) && (
                <span className="website-muted">{translate("cloudSandboxUsed")}</span>
              )}
              <button className="ghost" disabled={!!outgoing} onClick={() => void removeDialog()}>
                {translate("cloudDeleteChat")}
              </button>
            </div>
          ) : undefined,
          composerNotice:
            recommended && online && !outgoing && !history.length && !loading ? (
              <div className="cloud-recommendation">
                <span>{translate("cloudDeepSeekKeySaved")}</span>
                <button
                  type="button"
                  disabled={switchingModel}
                  onClick={() => void applyRecommendation()}
                >
                  {translate("cloudUseRecommended", { model: cloudModelName(recommended) })}
                </button>
              </div>
            ) : undefined,
          composerControls: (
            <>
              <CloudModelButton
                model={model}
                loading={online === null || switchingModel}
                onClick={() => setModelOpen(true)}
              />
              {inlineCalculation && (
                <button
                  type="button"
                  className="cloud-calculate"
                  aria-pressed={calculation}
                  aria-label={translate("cloudCalculation")}
                  title={translate("cloudCalculationHelp")}
                  disabled={!!outgoing || loading}
                  onClick={() => setCalculation(!calculation)}
                >
                  <span aria-hidden="true">∑</span>
                  <span>{translate("cloudCalculate")}</span>
                </button>
              )}
              {taskMode && (
                <span className="cloud-legacy-tool">{translate("cloudCalculation")}</span>
              )}
            </>
          ),
          error,
          clearError: () => setError(""),
          setDraft: (text) => {
            drafts.current.setText(id, text);
            setDraft(text);
          },
          removeFile: (fileId) =>
            setFiles(
              id,
              files.filter((file) => file.id !== fileId),
            ),
          selectSession: (target) => {
            if (active.current) return;
            const saved = dialogs.some((dialog) => dialog.id === target);
            const legacy = tasks.some((dialog) => dialog.id === target);
            if (saved && legacy !== taskMode)
              return onConversation(legacy ? "tasks" : "chat", target);
            return select(target, saved);
          },
          newSession: () => {
            if (active.current) return;
            if (taskMode && props.chatEnabled) return onConversation("chat", null);
            void select(browserId(), false);
          },
          send,
          stop,
          addFiles,
          composerAttachments: chatCapability !== undefined,
          attachmentAccept: chatCapability
            ? [
                ...chatCapability.attachments.textTypes,
                ...chatCapability.attachments.imageTypes,
                ".txt",
                ".md",
                ".markdown",
              ].join(",")
            : undefined,
          refreshSessions: refresh,
          refreshConfiguration: nothing,
          onAuthLost: nothing,
          loading,
        }}
      />
      {modelOpen && (
        <CloudModelDialog
          model={model}
          defaults={modelDefaults}
          onChange={(next) => {
            setModel(next);
            setError("");
          }}
          onDismiss={() => setModelOpen(false)}
        />
      )}
    </>
  );
}
