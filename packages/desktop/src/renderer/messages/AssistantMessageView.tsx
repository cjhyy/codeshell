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

  const when = message.done && formatMessageTime(message.doneAt);
  const actions = message.done && (
    <div
      className={
        author
          ? "ml-auto flex shrink-0 items-center gap-1 font-normal"
          : "cs-message-actions mt-1 flex min-h-7 items-center gap-2"
      }
    >
      {when && <span className="text-[11px] tabular-nums text-muted-foreground">{when}</span>}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={
          author
            ? "size-6 p-0 text-muted-foreground hover:text-foreground"
            : "inline-flex h-7 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        }
        onClick={onCopy}
        aria-label={t("msg.assistant.copyAria")}
        title={author ? t(copied ? "msg.assistant.copied" : "msg.assistant.copy") : undefined}
      >
        {copied ? <Check size={author ? 14 : 11} /> : <Copy size={author ? 14 : 11} />}
        {!author && <span>{copied ? t("msg.assistant.copied") : t("msg.assistant.copy")}</span>}
      </Button>
    </div>
  );

  const response = (
    <StreamingMarkdown
      text={message.text}
      done={message.done}
      cwd={cwd}
      sessionId={sessionId}
      sessionMainRootId={sessionMainRootId}
      rootStatus={rootStatus}
    />
  );
  return (
    <div
      className="group min-w-0 max-w-full px-4 py-2 text-sm"
      data-message-kind="assistant"
      data-message-state={message.done ? "done" : "streaming"}
    >
      <div
        className={
          author
            ? "mb-1 flex items-center gap-2 text-xs font-semibold"
            : "cs-response-label mb-2 items-center gap-2 text-xs font-semibold"
        }
      >
        {author ?? (
          <>
            <span className="inline-flex size-5 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Terminal size={14} aria-hidden="true" />
            </span>
            CodeShell
          </>
        )}
        {author && actions}
      </div>
      {author ? <div data-actor-response="" className="pl-9">{response}</div> : response}
      {!author && actions}
    </div>
  );
}

export const AssistantMessageView = memo(AssistantMessageViewImpl);
