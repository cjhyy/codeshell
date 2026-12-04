import React, { useEffect, useId, useState } from "react";
import type { ExecutionEventPage, RemoteModelTraceApi } from "../model-trace-api.js";

const copy = {
  zh: {
    title: "执行生命周期",
    empty: "没有匹配的执行记录",
    loading: "正在读取执行记录…",
    timeline: "事件时间线",
    back: "返回执行列表",
    next: "下一页",
    prev: "上一页",
    retry: "重试",
    session: "会话",
    tool: "工具",
    approval: "审批",
    lifecycle: "生命周期",
  },
  en: {
    title: "Execution lifecycles",
    empty: "No matching executions",
    loading: "Loading execution history…",
    timeline: "Event timeline",
    back: "Back to executions",
    next: "Next page",
    prev: "Previous page",
    retry: "Retry",
    session: "Session",
    tool: "Tool",
    approval: "Approval",
    lifecycle: "Lifecycle",
  },
};
type Reader = Pick<RemoteModelTraceApi, "executionEvents">;

export function ExecutionLifecycleHistory({
  api,
  lang,
  revision,
  sessionId,
  initialTraceId,
}: {
  api: Reader;
  lang: "zh" | "en";
  revision: number;
  sessionId?: string;
  initialTraceId?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="cs-execution-history">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {copy[lang].title}
      </button>
      <div id={id} hidden={!open}>
        {open && (
          <ExecutionHistoryPage
            key={JSON.stringify([sessionId, initialTraceId])}
            api={api}
            lang={lang}
            revision={revision}
            sessionId={sessionId}
            initialTraceId={initialTraceId}
          />
        )}
      </div>
    </section>
  );
}

function ExecutionHistoryPage({
  api,
  lang,
  revision,
  sessionId,
  initialTraceId,
}: {
  api: Reader;
  lang: "zh" | "en";
  revision: number;
  sessionId?: string;
  initialTraceId?: string;
}) {
  const l = copy[lang];
  const [selection, setSelection] = useState<
    { traceId: string; sessionId?: string; withoutSession?: boolean } | undefined
  >(initialTraceId ? { traceId: initialTraceId, sessionId } : undefined);
  const traceId = selection?.traceId;
  const timelineSession = selection?.sessionId ?? sessionId;
  const withoutSession = selection?.withoutSession;
  const [listCursors, setListCursors] = useState<(string | undefined)[]>([undefined]);
  const [timelineCursors, setTimelineCursors] = useState<(string | undefined)[]>([undefined]);
  const [attempt, setAttempt] = useState(0);
  const cursors = traceId ? timelineCursors : listCursors;
  const setCursors = traceId ? setTimelineCursors : setListCursors;
  const cursor = cursors.at(-1);
  const key = JSON.stringify([traceId, timelineSession, withoutSession, cursor, revision, attempt]);
  const [result, setResult] = useState<{
    api: Reader;
    key: string;
    page?: ExecutionEventPage;
    error?: string;
  }>();
  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() =>
        api.executionEvents({
          traceId,
          sessionId: timelineSession,
          withoutSession,
          cursor,
          limit: 25,
        }),
      )
      .then(
        (page) => {
          if (active) setResult({ api, key, page });
        },
        (error) => {
          if (active)
            setResult({ api, key, error: error instanceof Error ? error.message : String(error) });
        },
      );
    return () => {
      active = false;
    };
  }, [api, key, traceId, timelineSession, withoutSession, cursor]);
  const current = result?.api === api && result.key === key ? result : undefined;
  return (
    <div style={{ maxHeight: "45vh", overflowY: "auto", overflowWrap: "anywhere" }}>
      {traceId && (
        <div>
          <button type="button" onClick={() => setSelection(undefined)}>
            {l.back}
          </button>
          <h3>
            {l.timeline} · {traceId}
          </h3>
        </div>
      )}
      {!current ? (
        <p role="status">{l.loading}</p>
      ) : current.error !== undefined ? (
        <div role="alert">
          {current.error}{" "}
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>
            {l.retry}
          </button>
        </div>
      ) : !current.page?.items.length ? (
        <p>{l.empty}</p>
      ) : (
        <ul>
          {current.page.items.map((event) => (
            <li key={JSON.stringify([event.traceId, event.id])} style={{ paddingBlock: "0.35em" }}>
              {traceId ? (
                <strong>
                  {l[event.kind]} · {event.name}
                </strong>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setTimelineCursors([undefined]);
                    setSelection({
                      traceId: event.traceId,
                      sessionId: event.sessionId,
                      withoutSession: !event.sessionId,
                    });
                  }}
                >
                  {event.name} · {event.runId ?? event.traceId}
                </button>
              )}
              <div>
                {new Date(event.startedAt).toLocaleString(lang)} · {event.status}
                {event.endedAt !== undefined && event.endedAt >= event.startedAt && (
                  <> · {event.endedAt - event.startedAt} ms</>
                )}
              </div>
              {event.sessionId && (
                <div>
                  {l.session} · {event.sessionId}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {cursors.length > 1 && (
        <button type="button" onClick={() => setCursors((previous) => previous.slice(0, -1))}>
          {l.prev}
        </button>
      )}
      {current?.page?.nextCursor && (
        <button type="button" onClick={() => setCursors([...cursors, current.page!.nextCursor])}>
          {l.next}
        </button>
      )}
    </div>
  );
}
