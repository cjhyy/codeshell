import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import { useT } from "../../i18n/I18nProvider";
import { useLocalRuntimeActions } from "../../runtime/RuntimeCapabilities";
import type { BackgroundItem } from "./background";
import { Output } from "./Fields";
import { useScope } from "./scope";

const REFRESH_MS = 2000;
type Tail = Awaited<ReturnType<typeof window.codeshell.backgroundShellTail>>;

/** An opened row must have something to say. */
export function hasBackgroundDetail(item: BackgroundItem): boolean {
  return !!(item.result || item.error || (item.type === "commandExecution" && item.command));
}

/** The command's own log: live while it runs, and still there after it ends. */
function ShellTail({ shellId, running }: { shellId: string; running: boolean }) {
  const { t } = useT();
  const { sessionId } = useScope().identity;
  const [tail, setTail] = useState<Tail>();
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (!running || document.visibilityState !== "hidden") {
        try {
          const next = await window.codeshell.backgroundShellTail(sessionId, shellId);
          if (!live) return;
          setTail((held) => (held && next && held.text === next.text ? held : next));
          setFailed(false);
        } catch {
          if (!live) return;
          setFailed(true);
        }
      }
      if (live && running) timer = setTimeout(() => void read(), REFRESH_MS);
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [sessionId, shellId, running]);

  // Stay on the newest line unless the reader scrolled up.
  useLayoutEffect(() => {
    if (box.current && follow.current) box.current.scrollTop = box.current.scrollHeight;
  }, [tail]);

  if (tail === undefined && !failed) return null;
  const text = tail?.text.trimEnd();
  const missing =
    failed && !tail
      ? "sessionItems.failed"
      : tail === null
        ? "sessionItems.tasks.outputGone"
        : running
          ? "sessionItems.tasks.noOutputYet"
          : "sessionItems.tasks.noOutput";
  return (
    <div className="flex min-w-0 flex-col gap-1" data-shell-tail={shellId}>
      <span className="text-[11px] font-semibold uppercase tracking-[0.03em] text-muted-foreground">
        {t(running || tail?.truncated ? "sessionItems.tasks.latest" : "sessionItems.tasks.output")}
      </span>
      {text ? (
        <pre
          ref={box}
          tabIndex={0}
          onScroll={({ currentTarget: el }) => {
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16;
          }}
          className="m-0 max-h-64 min-w-0 overflow-auto overscroll-contain whitespace-pre-wrap rounded-md bg-muted/40 p-2 font-mono text-xs leading-5 [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {text}
        </pre>
      ) : (
        <p>{t(missing)}</p>
      )}
    </div>
  );
}

function Command({ item }: { item: SessionItemOf<"commandExecution"> }) {
  const local = useLocalRuntimeActions();
  return (
    <>
      {item.cwd && <p className="break-all font-mono text-muted-foreground">{item.cwd}</p>}
      <Output item={item} field="command" value={item.command} />
      {local && item.workId && (
        <ShellTail shellId={item.workId} running={item.status === "inProgress"} />
      )}
    </>
  );
}

export function BackgroundDetail({ item }: { item: BackgroundItem }) {
  // A command's stored error only repeats its exit code, which the row states.
  if (item.type === "commandExecution") return <Command item={item} />;
  return (
    <>
      <Output item={item} field="result" value={item.result} />
      <Output item={item} field="error" value={item.error} />
    </>
  );
}
