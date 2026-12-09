import { browserActivityNeedsAttention } from "../src/lib/browser-activity.js";
import {
  readBrowserTakeover,
  takeoverReasons,
  takeoverStates,
} from "../src/lib/browser-takeover.js";
import React from "react";
import {
  currentWorkbenchText,
  useWorkbenchLanguage,
  type WorkbenchMessage,
  type WorkbenchText,
} from "./workbench-i18n.js";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatItem } from "../src/lib/streamReducer.js";
import type { HistoryDetailLoader } from "./workbench-types.js";
import { HistoryDetailBody } from "./HistoryDetailBody.js";
import { ExpandedHistoryText } from "./ExpandedHistoryText.js";
import { toolFileBlocks } from "./toolFileBlocks.js";
import "./message-content.css";

/** Markdown is untrusted display content. Network images are deliberately
 * represented as links so rendering a reply never sends a tracking request. */
export function safeMessageLink(value: string): string | undefined {
  const candidate = value.trim();
  if (!candidate || /[\u0000-\u0020\u007f]/.test(candidate)) return undefined;
  try {
    const url = new URL(candidate);
    if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") {
      return candidate;
    }
  } catch {
    // Workspace paths are presented as text until a host supplies file access.
  }
  return undefined;
}

function isFileReference(value: string): boolean {
  return (
    !!value &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !/^[a-z][a-z\d+.-]*:/i.test(value) &&
    !value.startsWith("//")
  );
}

/** Markdown destinations are URL-encoded; filesystem paths cross the host boundary decoded once. */
export function messageFilePath(value: string): string | undefined {
  if (!isFileReference(value)) return undefined;
  const destination = value.split(/[?#]/, 1)[0];
  if (!destination) return undefined;
  try {
    const path = decodeURIComponent(destination);
    return isFileReference(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const previous = document.activeElement;
  const input = document.createElement("textarea");
  input.value = value;
  input.setAttribute("aria-label", currentWorkbenchText("copyContent"));
  input.style.cssText = "position:fixed;left:-10000px;top:0";
  document.body.append(input);
  try {
    input.select();
    if (!document.execCommand("copy")) throw new Error(currentWorkbenchText("copyUnavailable"));
  } finally {
    input.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

export function MessageCopyButton({
  text,
  label,
  labelMessage = "copy",
}: {
  text: string;
  label?: string;
  labelMessage?: WorkbenchMessage;
}) {
  const { translate } = useWorkbenchLanguage();
  const copyLabel = label ?? translate(labelMessage);
  const [status, setStatus] = React.useState<"idle" | "copied" | "error">("idle");
  const mounted = React.useRef(true);
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const copy = async () => {
    clearTimeout(timer.current);
    try {
      await copyText(text);
      if (mounted.current) setStatus("copied");
    } catch {
      if (mounted.current) setStatus("error");
    }
    if (mounted.current) timer.current = setTimeout(() => setStatus("idle"), 2_500);
  };
  return (
    <button
      className="message-copy"
      onClick={() => void copy()}
      aria-label={copyLabel}
      title={copyLabel}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
      >
        {status === "copied" ? (
          <path d="m5 12 4 4L19 6" />
        ) : (
          <>
            <rect x="8" y="8" width="12" height="12" rx="2" />
            <path d="M16 8V4H4v12h4" />
          </>
        )}
      </svg>
      <span>
        {status === "copied"
          ? translate("copied")
          : status === "error"
            ? translate("copyFailed")
            : copyLabel}
      </span>
    </button>
  );
}

function nodeText(value: React.ReactNode): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(value))
    return nodeText(value.props.children);
  return "";
}

// Highlight only settled, labelled fences. The literal code remains visible while
// grammars load, for oversized blocks and if this tab outlives its asset bundle.
const HighlightCode = React.lazy(() =>
  import("./code-highlight.js").catch(() => ({
    default: ({ text }: { language: string; text: string }) => <code>{text}</code>,
  })),
);
const maxHighlightLength = 32 * 1024;

function CodeBlock({ children }: { children?: React.ReactNode }) {
  const { translate } = useWorkbenchLanguage();
  const code = React.Children.toArray(children).find((child) => React.isValidElement(child));
  const className = React.isValidElement<{ className?: string }>(code)
    ? (code.props.className ?? "")
    : "";
  const language = className.match(/(?:^|\s)language-([\w+-]+)/)?.[1];
  const text = nodeText(children);
  const source = text.replace(/\n$/, "");
  return (
    <div className="message-code-block">
      <div className="message-code-heading">
        <span>{language ?? translate("code")}</span>
        <MessageCopyButton text={source} label={translate("copyCode")} />
      </div>
      <pre tabIndex={0}>
        {language && text.length <= maxHighlightLength ? (
          <React.Suspense fallback={children}>
            <HighlightCode language={language.toLowerCase()} text={text} />
          </React.Suspense>
        ) : (
          children
        )}
      </pre>
    </div>
  );
}

function MarkdownText({ message }: { message: WorkbenchMessage }) {
  const { translate } = useWorkbenchLanguage();
  return translate(message);
}

function MarkdownTable({ children }: { children?: React.ReactNode }) {
  const { translate } = useWorkbenchLanguage();
  return (
    <div
      className="message-table-scroll"
      role="region"
      aria-label={translate("table")}
      tabIndex={0}
    >
      <table>{children}</table>
    </div>
  );
}

function markdownComponents(onOpenFile?: (path: string) => void): Components {
  return {
    a: ({ href, children, title }) => {
      const safe = safeMessageLink(href ?? "");
      if (safe)
        return (
          <a
            href={safe}
            title={title}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
          >
            {children}
          </a>
        );
      const file = href ? messageFilePath(href) : undefined;
      if (file)
        return (
          <span className="message-file-reference" title={file}>
            {onOpenFile ? (
              <button className="message-file-open" onClick={() => onOpenFile(file)}>
                {children}
              </button>
            ) : (
              children
            )}
            <MessageCopyButton text={file} labelMessage="copyPath" />
          </span>
        );
      return <span>{children}</span>;
    },
    img: ({ src, alt }) => {
      const safe = safeMessageLink(typeof src === "string" ? src : "");
      const file = typeof src === "string" ? messageFilePath(src) : undefined;
      return safe ? (
        <a
          className="message-image-reference"
          href={safe}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
        >
          {alt || <MarkdownText message="image" />}
          <span>
            <MarkdownText message="openImage" />
          </span>
        </a>
      ) : file && onOpenFile ? (
        <button className="message-image-reference" title={file} onClick={() => onOpenFile(file)}>
          {alt || <MarkdownText message="image" />}
          <span>
            <MarkdownText message="viewImage" />
          </span>
        </button>
      ) : (
        <span className="message-image-reference">
          {alt || <MarkdownText message="image" />}
          <span>
            <MarkdownText message="imagePathUnavailable" />
          </span>
        </span>
      );
    },
    pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
    table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
  };
}

export interface VisibleReplyText {
  text: string;
  complete: boolean;
}

/** Report only the body actually mounted by the history disclosure, never fetch for copying. */
function VisibleReplyBody({
  text,
  complete,
  onChange,
  children,
}: VisibleReplyText & {
  onChange?: (body?: VisibleReplyText) => void;
  children: React.ReactNode;
}) {
  React.useLayoutEffect(() => {
    onChange?.({ text, complete });
    return () => onChange?.();
  }, [text, complete, onChange]);
  return <>{children}</>;
}

/** Match Desktop's fast streaming path; parse Markdown only for settled text. */
export const MessageContent = React.memo(function MessageContent({
  text,
  reasoning = "",
  streaming = false,
  onOpenFile,
  reasoningDetailRef,
  textDetailRef,
  loadHistoryDetail,
  reloadHistory,
  detailScope = "",
  showCopy = true,
  onVisibleTextChange,
  onReasoningOpen,
}: {
  text: string;
  reasoning?: string;
  streaming?: boolean;
  onOpenFile?: (path: string) => void;
  reasoningDetailRef?: string;
  textDetailRef?: string;
  loadHistoryDetail?: HistoryDetailLoader;
  reloadHistory?: () => void;
  detailScope?: string;
  /** Process narration and grouped answer fragments share a single outer action. */
  showCopy?: boolean;
  onVisibleTextChange?: (body?: VisibleReplyText) => void;
  onReasoningOpen?: () => void;
}) {
  const { translate } = useWorkbenchLanguage();
  const components = React.useMemo(() => markdownComponents(onOpenFile), [onOpenFile]);
  const [reasoningOpen, setReasoningOpen] = React.useState(false);
  return (
    <div className="message-content">
      {reasoning || reasoningDetailRef ? (
        <details
          className="message-reasoning"
          onToggle={(event) => {
            setReasoningOpen(event.currentTarget.open);
            if (event.currentTarget.open) onReasoningOpen?.();
          }}
        >
          <summary>{streaming && !text ? translate("thinking") : translate("reasoning")}</summary>
          {reasoningOpen && (
            <HistoryDetailBody
              key={`${detailScope}:${reasoningDetailRef ?? "local"}`}
              reference={reasoningDetailRef}
              load={loadHistoryDetail}
              reload={reloadHistory}
            >
              {(detail) => (
                <pre>
                  {reasoningDetailRef
                    ? detail?.reasoning || translate("reasoningNotSaved")
                    : reasoning}
                </pre>
              )}
            </HistoryDetailBody>
          )}
        </details>
      ) : null}
      <ExpandedHistoryText
        text={text}
        reference={textDetailRef}
        scope={detailScope}
        load={loadHistoryDetail}
        reload={reloadHistory}
      >
        {(body, complete) => (
          <VisibleReplyBody text={body} complete={complete} onChange={onVisibleTextChange}>
            {streaming ? (
              <div className="message-streaming">
                {body || (!reasoning ? translate("thinkingReply") : "")}
                <span className="cursor" aria-hidden="true">
                  ▍
                </span>
              </div>
            ) : body ? (
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                urlTransform={(value) =>
                  safeMessageLink(value) ?? (isFileReference(value) ? value : "")
                }
                components={components}
              >
                {body}
              </ReactMarkdown>
            ) : null}
            {showCopy && !streaming && body ? (
              <div className="message-actions">
                <MessageCopyButton
                  text={body}
                  label={complete ? translate("copyReply") : translate("copyVisibleReply")}
                />
              </div>
            ) : null}
          </VisibleReplyBody>
        )}
      </ExpandedHistoryText>
    </div>
  );
});

export function toolDisplaySummary(item: Extract<ChatItem, { kind: "tool" }>): string {
  const args = item.args ?? {};
  const summary =
    item.summary ||
    [args.description, args.command, args.file_path, args.path, args.query, args.url].find(
      (value) => typeof value === "string" && value.trim(),
    );
  return typeof summary === "string" ? summary.replace(/\s+/g, " ").slice(0, 180) : "";
}

export const ToolMessage = React.memo(function ToolMessage({
  item,
  running,
  loadHistoryDetail,
  reloadHistory,
  detailScope = "",
  onOpenChange,
}: {
  item: Extract<ChatItem, { kind: "tool" }>;
  running: boolean;
  loadHistoryDetail?: HistoryDetailLoader;
  reloadHistory?: () => void;
  detailScope?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const { translate } = useWorkbenchLanguage();
  const handoff =
    item.browserTakeover ??
    ((item.name === "browser_observe" ||
      (item.name === "browser_act" && item.args?.action === "request_takeover")) &&
    typeof item.result === "string"
      ? readBrowserTakeover(item.result)
      : undefined);
  if (handoff)
    return (
      <section
        className="message-tool-card"
        aria-label="浏览器接管"
        data-browser-handoff={handoff.state}
      >
        <strong>{takeoverReasons[handoff.reason]}</strong> ·{" "}
        {handoff.state === "waiting" ? "请在桌面查看或交还" : takeoverStates[handoff.state]}
        {/* A settled handoff stays one line; the activity already names the page. */}
        {handoff.state === "waiting" && (handoff.title || handoff.url) && (
          <div className="message-tool-summary" title={handoff.url || undefined}>
            {handoff.title || handoff.url}
          </div>
        )}
      </section>
    );
  if (item.name === "browser_act" && browserActivityNeedsAttention(item.result))
    return (
      <p className="message-tool-summary" role="status">
        {item.result}
      </p>
    );

  const summary = toolDisplaySummary(item);
  const status = item.done
    ? item.error
      ? translate("toolFailed")
      : translate("complete")
    : running
      ? translate("toolRunning")
      : translate("toolIncomplete");
  return (
    <details
      className={`message-tool-card${item.error ? " message-tool-error" : ""}`}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        onOpenChange?.(event.currentTarget.open);
      }}
    >
      <summary>
        <span className="message-tool-indicator" aria-hidden="true">
          {item.done ? (item.error ? "!" : "✓") : "·"}
        </span>
        <span className="message-tool-name">{item.name}</span>
        <span className="message-tool-summary">{summary}</span>
        <span className="message-tool-status">{status}</span>
      </summary>
      {open && (
        <HistoryDetailBody
          key={`${detailScope}:${item.detailRef ?? "local"}`}
          reference={item.detailRef}
          load={loadHistoryDetail}
          reload={reloadHistory}
        >
          {(detail) => {
            const args = item.detailRef ? detail?.args : item.args;
            const result = item.detailRef ? detail?.result : item.result;
            const { blocks, rest } = toolFileBlocks(item.name, args);
            return (
              <>
                {Object.keys(rest).length ? (
                  <div className="message-tool-section">
                    <strong>{translate("toolArguments")}</strong>
                    <pre tabIndex={0}>{JSON.stringify(rest, null, 2)}</pre>
                  </div>
                ) : null}
                {blocks.map((block, index) => (
                  <div className="message-tool-section" key={`${block.label}:${index}`}>
                    <strong>{block.label}</strong>
                    <pre
                      tabIndex={0}
                      className={block.tone ? `message-tool-${block.tone}` : undefined}
                    >
                      {block.text}
                    </pre>
                  </div>
                ))}
                <div className="message-tool-section">
                  <div className="message-tool-result-heading">
                    <strong>{translate("toolResult")}</strong>
                    {result ? (
                      <MessageCopyButton text={result} label={translate("copyResult")} />
                    ) : null}
                  </div>
                  <pre tabIndex={0}>
                    {result ??
                      (item.done
                        ? translate("emptyToolResult")
                        : running
                          ? translate("waitingToolResult")
                          : translate("toolResultNotSaved"))}
                  </pre>
                </div>
              </>
            );
          }}
        </HistoryDetailBody>
      )}
    </details>
  );
});

export function subagentStatusLabel(
  status: string,
  translate: WorkbenchText = currentWorkbenchText,
): string {
  switch (status) {
    case "running":
      return translate("agentRunning");
    case "completed":
      return translate("complete");
    case "error":
      return translate("toolFailed");
    case "recorded":
      return translate("agentHistory");
    default:
      return status;
  }
}
