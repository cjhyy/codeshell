import React, { memo } from "react";
import { Copy, Check, Terminal } from "lucide-react";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { stripMarkdownToPlain } from "../markdown/stripMarkdown";
import { formatMessageTime } from "../messages/time";
import type { AssistantMessage } from "../types";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import type { MarkdownRootStatus } from "../Markdown";
import { useCopyFeedback } from "../ui/useCopyFeedback";
import { useToast } from "../ui/ToastProvider";

interface Props {
  message: AssistantMessage;
  author?: React.ReactNode;
  /** Session workspace dir — lets Markdown resolve relative image paths. */
  cwd?: string | null;
  sessionId?: string | null;
  sessionMainRootId?: string | null;
  rootStatus?: MarkdownRootStatus;
}

/**
 * One done/streaming assistant turn, plus a footer action row (just
 * a copy button today). Streaming uses the same plain `<pre>` shell
 * as before — we don't want to thrash ReactMarkdown re-parses on
 * every token. Once `done` we render proper markdown and surface
 * the copy affordance.
 *
 * Memoized — the reducer produces a new AssistantMessage object only
 * when that specific message's text/done changes, so siblings skip
 * re-render entirely during a long session.
 */
function AssistantMessageViewImpl({
  message,
  author,
  cwd,
  sessionId,
  sessionMainRootId,
  rootStatus,
}: Props) {
  const { t } = useT();
  const { copied, copy } = useCopyFeedback(message.id);
  const toast = useToast();
  // Nothing to draw without text — this view renders only `message.text`
  // (tool calls are separate ToolMessages). A streaming assistant starts
  // empty (suppress until the first token), and replay emits a done empty
  // assistant for every tool-only turn (e.g. a TodoWrite turn with no prose):
  // transcript-reader fires stream_request_start → text_delta("") →
  // assistant_message, leaving done:true text:"". Guarding only the !done
  // case let those render as blank bubbles after refresh. Suppress both.
  if (message.text === "") return null;

  const onCopy = async (): Promise<void> => {
    const plain = stripMarkdownToPlain(message.text);
    if (!(await copy(plain))) toast({ message: t("msg.copyFailed"), variant: "error" });
  };

  return (
    <div
      className="group min-w-0 max-w-full px-4 py-2 text-sm"
      data-message-kind="assistant"
      data-message-state={message.done ? "done" : "streaming"}
    >
      <div className="cs-response-label mb-2 items-center gap-2 text-xs font-semibold">
        {author ?? (
          <>
            <span className="inline-flex size-5 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Terminal size={14} aria-hidden="true" />
            </span>
            CodeShell
          </>
        )}
      </div>
      <StreamingMarkdown
        text={message.text}
        done={message.done}
        cwd={cwd}
        sessionId={sessionId}
        sessionMainRootId={sessionMainRootId}
        rootStatus={rootStatus}
      />
      {message.done && (
        <div className="cs-message-actions mt-1 flex min-h-7 items-center gap-2">
          {(() => {
            // Footer shows the absolute answer time (today→time, 昨天,
            // weekday this week, else full date) — not the process/elapsed
            // duration, which lives on the turn-process card instead.
            const when = formatMessageTime(message.doneAt);
            if (!when) return null;
            return <span className="text-[11px] tabular-nums text-muted-foreground">{when}</span>;
          })()}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onCopy}
            aria-label={t("msg.assistant.copyAria")}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? t("msg.assistant.copied") : t("msg.assistant.copy")}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

export const AssistantMessageView = memo(AssistantMessageViewImpl);
