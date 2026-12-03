import React from "react";
import { initialChatState, reduceStream } from "../src/lib/streamReducer.js";
import { useAccountSession } from "./AccountSessionProvider.js";
import { browserId } from "./auth.js";
import { SessionDrafts } from "./drafts.js";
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

interface Model {
  model: string;
  provider: "openai" | "deepseek" | "openrouter";
}

interface Turn {
  id: string;
  seq: number;
  prompt: string;
  reply: string;
}

const titleOf = (dialog?: Dialog) => dialog?.title || "新对话";
const apiPath = (id: string) => `/chat/dialogs/${encodeURIComponent(id)}`;
const nothing = () => {};

export function CloudChat({
  identity,
  onProjects,
  renderAccountControl,
}: {
  identity: string;
  onProjects: () => void;
  renderAccountControl: (navigation: WorkbenchNavigation) => React.ReactNode;
}) {
  const { request, workspaceActive } = useAccountSession();
  const [dialogs, setDialogs] = React.useState<Dialog[]>([]);
  const [id, setId] = React.useState(browserId);
  const [history, setHistory] = React.useState<Turn[]>([]);
  const [draft, setDraft] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [online, setOnline] = React.useState(false);
  const [error, setError] = React.useState("");
  const [outgoing, setOutgoing] = React.useState<string>();
  const [model, setModel] = React.useState<Model | null>(null);
  const [savingModel, setSavingModel] = React.useState(false);
  const [modelError, setModelError] = React.useState("");
  const modelDialog = React.useRef<HTMLDialogElement>(null);
  const modelButton = React.useRef<HTMLButtonElement>(null);
  const active = React.useRef<AbortController | null>(null);
  const lookup = React.useRef<AbortController | null>(null);
  const drafts = React.useRef(new SessionDrafts());
  const retry = React.useRef<{ id: string; turnId: string; after: number; text: string } | null>(
    null,
  );

  const refresh = React.useCallback(
    async (signal?: AbortSignal) => {
      try {
        const result = await request<{
          dialogs: Dialog[];
          model: string | null;
          provider: Model["provider"] | null;
        }>("/chat", "GET", undefined, signal);
        if (signal?.aborted || !workspaceActive(identity)) return;
        setDialogs(result.dialogs);
        setModel(
          result.model && result.provider
            ? { model: result.model, provider: result.provider }
            : null,
        );
        setOnline(true);
      } catch (cause) {
        if (signal?.aborted || !workspaceActive(identity)) return;
        setOnline(false);
        setError(cause instanceof Error ? cause.message : "云端聊天暂时无法连接。");
      }
    },
    [identity, request, workspaceActive],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => {
      controller.abort();
      active.current?.abort();
      lookup.current?.abort();
    };
  }, [refresh]);

  const select = async (next: string, saved: boolean) => {
    if (active.current) return;
    lookup.current?.abort();
    setId(next);
    setDraft(drafts.current.get(next).text);
    setHistory([]);
    setError("");
    if (!saved) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    lookup.current = controller;
    setLoading(true);
    try {
      const result = await request<{ turns: Turn[] }>(
        apiPath(next),
        "GET",
        undefined,
        controller.signal,
      );
      if (!controller.signal.aborted) setHistory(result.turns);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "无法读取云端对话。");
    } finally {
      if (lookup.current === controller) {
        lookup.current = null;
        setLoading(false);
      }
    }
  };

  const send = () => {
    if (!draft.trim() || active.current || loading || !online || !workspaceActive(identity))
      return false;
    if (!model) {
      modelDialog.current?.showModal();
      return false;
    }
    const controller = new AbortController();
    active.current = controller;
    setOutgoing(draft);
    setError("");
    const prior = retry.current;
    const turn =
      prior?.id === id && prior.text === draft && prior.after === history.length
        ? prior
        : { id, turnId: browserId(), after: history.length, text: draft };
    retry.current = turn;
    void request<{ turns: Turn[] }>(
      apiPath(id),
      "POST",
      {
        turnId: turn.turnId,
        after: turn.after,
        text: turn.text,
      },
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted || !workspaceActive(identity)) return;
        setHistory(result.turns);
        if (drafts.current.get(id).text === turn.text) {
          drafts.current.setText(id, "");
          setDraft("");
        }
        retry.current = null;
        void refresh(controller.signal);
      })
      .catch((cause) => {
        if (!controller.signal.aborted && workspaceActive(identity))
          setError(cause instanceof Error ? cause.message : "消息暂未发送完成。");
      })
      .finally(() => {
        if (active.current === controller) {
          active.current = null;
          setOutgoing(undefined);
        }
      });
    return true;
  };

  const current = dialogs.find((dialog) => dialog.id === id);
  const removeDialog = async () => {
    if (!current || active.current || !window.confirm("删除这段云端对话？")) return;
    try {
      await request(apiPath(id), "DELETE", {});
      drafts.current.setText(id, "");
      await select(browserId(), false);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法删除这段对话。");
    }
  };

  const saveModel = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const name = String(data.get("model") ?? "").trim();
    const provider = String(data.get("provider") ?? "openai");
    const key = String(data.get("key") ?? "").trim();
    if (!name || !key || savingModel) return;
    setSavingModel(true);
    setModelError("");
    try {
      const result = await request<Model>("/chat/model", "PUT", { model: name, key, provider });
      setModel(result);
      form.reset();
      modelDialog.current?.close();
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : "模型未能保存，请重试。");
    } finally {
      setSavingModel(false);
    }
  };

  const disconnectModel = async () => {
    if (!model || savingModel) return;
    setSavingModel(true);
    setModelError("");
    try {
      await request("/chat/model", "DELETE", {});
      setModel(null);
      modelDialog.current?.close();
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : "模型未能移除，请重试。");
    } finally {
      setSavingModel(false);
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
      event("user_message", turn.prompt);
      event("stream_request_start");
      event("text_delta", turn.reply);
      event("turn_complete");
    }
    if (outgoing) {
      event("user_message", outgoing);
      event("stream_request_start");
    }
    return next;
  }, [id, history, outgoing]);

  return (
    <>
      <Workbench
        onBackToProjects={onProjects}
        renderAccountControl={renderAccountControl}
        controller={{
          host: "cloud-chat",
          workspaceApi: false,
          connection: online ? "open" : "closed",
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
          workspaceName: "云端对话",
          workspaceKey: "cloud-chat",
          title: titleOf(current),
          configuration: null,
          configurationVersion: 0,
          sessionsVersion: 0,
          draft,
          files: [],
          uploading: false,
          uploadBusy: false,
          hasUnsent: drafts.current.unsent().length > 0,
          uncertain: false,
          running: outgoing !== undefined,
          localDrafts: drafts.current
            .unsent()
            .filter((entry) => !dialogs.some((dialog) => dialog.id === entry.sessionId)),
          approvals: [],
          approvalCount: () => 0,
          approvalContent: null,
          chatControls: current ? (
            <button className="ghost" disabled={!!outgoing} onClick={() => void removeDialog()}>
              删除对话
            </button>
          ) : undefined,
          composerControls: (
            <button
              className="model-button"
              ref={modelButton}
              onClick={() => modelDialog.current?.showModal()}
            >
              {model?.model ?? "连接模型"}
            </button>
          ),
          error,
          clearError: () => setError(""),
          setDraft: (text) => {
            drafts.current.setText(id, text);
            setDraft(text);
          },
          removeFile: nothing,
          selectSession: (target) =>
            select(
              target,
              dialogs.some((dialog) => dialog.id === target),
            ),
          newSession: () => void select(browserId(), false),
          send,
          stop: () => active.current?.abort(),
          addFiles: nothing,
          refreshSessions: refresh,
          refreshConfiguration: nothing,
          onAuthLost: nothing,
          loading,
        }}
      />
      <dialog
        ref={modelDialog}
        className="environment-dialog"
        aria-labelledby="cloud-model-title"
        onClose={() => {
          modelDialog.current?.querySelector("form")?.reset();
          setModelError("");
          modelButton.current?.focus();
        }}
      >
        <header>
          <h2 id="cloud-model-title">连接模型服务</h2>
        </header>
        <p>模型配置归当前账号所有。API Key 加密保存。发送对话时，消息会交给你配置的模型服务。</p>
        <form
          className="cloud-chat-model-form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveModel(event.currentTarget);
          }}
        >
          <label>
            模型服务
            <select
              name="provider"
              aria-label="模型服务"
              defaultValue={model?.provider ?? "openai"}
            >
              <option value="openai">OpenAI</option>
              <option value="deepseek">DeepSeek</option>
              <option value="openrouter">OpenRouter</option>
            </select>
          </label>
          <label>
            模型名称
            <input name="model" defaultValue={model?.model ?? ""} required maxLength={101} />
          </label>
          <label>
            API Key
            <input name="key" type="password" autoComplete="off" required maxLength={403} />
          </label>
          {modelError ? (
            <p className="form-error" role="alert">
              {modelError}
            </p>
          ) : null}
          <div className="website-action-row">
            {model ? (
              <button
                type="button"
                className="ghost"
                disabled={savingModel}
                onClick={() => void disconnectModel()}
              >
                移除模型
              </button>
            ) : null}
            <button
              type="button"
              className="ghost"
              disabled={savingModel}
              onClick={() => modelDialog.current?.close()}
            >
              取消
            </button>
            <button type="submit" className="library-button primary" disabled={savingModel}>
              {savingModel ? "正在保存…" : "保存模型"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
