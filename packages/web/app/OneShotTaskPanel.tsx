import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./auth.js";

const endpoint = "/api/v1/one-shot-tasks";
type State = "running" | "succeeded" | "failed" | "cancelled";
interface Task {
  id: string;
  state: State;
  startedAt: number;
  journal?: string;
  cleanupPending?: true;
}
const stateLabel: Record<State, string> = {
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

interface TaskStep {
  tool: string;
  outcome: "completed" | "error";
}

/** The runner's result line. Anything else is shown verbatim as a legacy text journal. */
function taskOutput(journal: string | undefined) {
  try {
    const value = JSON.parse(journal ?? "");
    if (value?.type !== "result" || typeof value.text !== "string") return undefined;
    // Steps are plain data: only bounded tool names with a known outcome, in runner order.
    const steps: TaskStep[] = Array.isArray(value.journal)
      ? value.journal
          .filter(
            (step: unknown): step is TaskStep =>
              typeof (step as TaskStep)?.tool === "string" &&
              (step as TaskStep).tool.length > 0 &&
              (step as TaskStep).tool.length <= 128 &&
              ((step as TaskStep).outcome === "completed" ||
                (step as TaskStep).outcome === "error"),
          )
          .slice(0, 100)
      : [];
    return {
      text: value.text,
      steps,
      branch: typeof value.branch?.branch === "string" ? value.branch.branch : undefined,
      attachment:
        value.attachment?.name === "output.txt" && typeof value.attachment?.text === "string"
          ? value.attachment.text
          : undefined,
    };
  } catch {
    return undefined;
  }
}

function downloadAttachment(text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "output.txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function OneShotTaskPanel() {
  const [prompt, setPrompt] = useState("");
  const [repository, setRepository] = useState("");
  const [context, setContext] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selected, setSelected] = useState<Task>();
  // Only the latest "view" request may fill the result; switching or closing retires older replies.
  const viewRequest = useRef(0);
  // Reuse the same ID if the POST reached the controller but its reply was lost.
  const [draft, setDraft] = useState<{ id: string; body: string }>();
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await api<{ tasks: Task[] }>(endpoint, { signal });
      if (!signal?.aborted) setTasks(result.tasks);
    } catch (error) {
      if (!signal?.aborted) setError(error instanceof Error ? error.message : String(error));
    }
  }, []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => void refresh(controller.signal), 4000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [open, refresh]);

  const update = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const output = taskOutput(selected?.journal);
  return (
    <details
      className="project-card"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (!next) {
          viewRequest.current++;
          setSelected(undefined);
        }
        setOpen(next);
      }}
    >
      <summary>一次性沙箱任务</summary>
      {open && (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const body = JSON.stringify({
                prompt,
                repository: repository.trim() || undefined,
                context: context.trim() || undefined,
              });
              const input = draft?.body === body ? draft : { id: crypto.randomUUID(), body };
              setDraft(input);
              void update(async () => {
                await api(endpoint + "/" + input.id, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: input.body,
                });
                setDraft(undefined);
                setPrompt("");
                setContext("");
                await refresh();
              });
            }}
          >
            <label>
              任务说明
              <textarea
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                maxLength={6000}
                disabled={busy}
              />
            </label>
            <label>
              仓库（可选）
              <input
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
                maxLength={129}
                disabled={busy}
              />
            </label>
            <label>
              交接摘要（可选）
              <textarea
                value={context}
                onChange={(event) => setContext(event.target.value)}
                maxLength={2000}
                disabled={busy}
              />
            </label>
            <button className="library-button" type="submit" disabled={busy || !prompt.trim()}>
              启动容器
            </button>
          </form>
          {error && <p role="alert">{error}</p>}
          <ul>
            {tasks.map((task) => (
              <li key={task.id}>
                <span>
                  {new Date(task.startedAt).toLocaleString()} · {stateLabel[task.state]}
                </span>
                {task.state === "running" || task.cleanupPending ? (
                  <button
                    className="library-button"
                    disabled={busy}
                    onClick={() =>
                      void update(async () => {
                        await api(endpoint + "/" + task.id + "/cancel", { method: "POST" });
                        await refresh();
                      })
                    }
                  >
                    {task.cleanupPending ? "重试清理" : "取消"}
                  </button>
                ) : (
                  <button
                    className="library-button"
                    disabled={busy}
                    onClick={() => {
                      const request = ++viewRequest.current;
                      setSelected(undefined);
                      void update(async () => {
                        const result = await api<{ task: Task }>(endpoint + "/" + task.id);
                        if (request === viewRequest.current) setSelected(result.task);
                      });
                    }}
                  >
                    查看任务日志
                  </button>
                )}
              </li>
            ))}
          </ul>
          {selected &&
            (output ? (
              <>
                {output.branch && (
                  <p>
                    分支 <code>{output.branch}</code>
                  </p>
                )}
                {output.steps.length > 0 && (
                  <ol aria-label="操作记录">
                    {output.steps.map((step, index) => (
                      <li key={index}>
                        {step.tool} · {step.outcome === "error" ? "失败" : "完成"}
                      </li>
                    ))}
                  </ol>
                )}
                {output.attachment !== undefined && (
                  <button
                    className="library-button"
                    onClick={() => downloadAttachment(output.attachment!)}
                  >
                    下载附件
                  </button>
                )}
                <pre aria-label="任务正文">{output.text || "没有正文"}</pre>
              </>
            ) : (
              <pre aria-label="任务日志">{selected.journal || "没有可用的任务日志"}</pre>
            ))}
        </>
      )}
    </details>
  );
}
