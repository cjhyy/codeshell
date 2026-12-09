import React, { memo, useState, useEffect, useRef, useId, useCallback } from "react";
import { ChevronRight, ChevronDown } from "lucide-react";
import { ToolCard } from "../tool-cards";
import { ThinkingMessageView } from "./ThinkingMessageView";
import { toolGroupActivityLabel, type ToolGroup } from "./streamGroups";
import { browserActivityNeedsAttention, useBrowserActivityPage } from "@cjhyy/code-shell-web";
import { useT } from "../i18n/I18nProvider";
import { Button } from "@/components/ui/button";
import type { AttachmentContext } from "../tool-cards/attachments";
import { useAnchoredLayoutChange } from "../chat/TranscriptScrollContext";

interface Props extends AttachmentContext {
  group: ToolGroup;
  turnEpoch?: number;
  defaultOpen?: boolean;
}

/**
 * Codex-style collapsed run of adjacent tool calls (any kind mixed).
 * Default state is collapsed with a one-line summary like
 * "已处理 5 条命令 ▶". Clicking expands the row to render every
 * member inline so the detail isn't lost.
 *
 * Groups may now contain transparent thinking/assistant items wedged
 * between tools (see streamGroups.ts foldAdjacentTools). The header
 * count still reflects tools-only; the expanded body renders each
 * inner item with its native component.
 *
 * At the end of its own running epoch, an untouched group returns to defaultOpen.
 * Once the reader chooses a state, completion and later turns preserve it.
 */
function ToolGroupCardImpl({ group, turnEpoch, defaultOpen = false, ...attachmentContext }: Props) {
  const [open, setOpen] = useState(group.browser ? false : defaultOpen);
  const anchoredChange = useAnchoredLayoutChange();
  const manuallyToggled = useRef(false);
  const detailsId = useId();
  const previousEpochRef = useRef(turnEpoch);
  const ranInEpochRef = useRef(false);
  const running = group.items.some((item) => item.kind === "tool" && item.status === "running");
  useEffect(() => {
    if (turnEpoch !== undefined && previousEpochRef.current !== turnEpoch) {
      if (ranInEpochRef.current && !manuallyToggled.current)
        setOpen(group.browser ? false : defaultOpen);
      ranInEpochRef.current = false;
    }
    // Latch activity until the turn ends, including tools that finish before
    // the assistant's final answer and the subsequent epoch bump.
    if (running) ranInEpochRef.current = true;
    previousEpochRef.current = turnEpoch;
  }, [defaultOpen, group.browser !== undefined, running, turnEpoch]);
  const t = useT().t;
  const label = group.browser ? t("chat.browserActivity.title") : toolGroupActivityLabel(group);
  const expanded = open;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const sessionId = attachmentContext.sessionId;
  const loadPage = useCallback(
    (ids: string[]) =>
      sessionId ? window.codeshell.browserActivity(sessionId, ids) : Promise.resolve(null),
    [sessionId],
  );
  // A handoff row already names its page, and the page it hands over is
  // typically a sign-in or verification form: never request that activity's
  // Host preview, so no form pixels reach the chat, including for old records.
  const handoff = group.browser !== undefined && group.items.some(isHandoffItem);
  const finishedIds =
    group.browser && !handoff
      ? group.items.flatMap((item) =>
          item.kind === "tool" && item.status !== "running" ? [item.id] : [],
        )
      : [];
  const page = useBrowserActivityPage(sessionId ?? "", finishedIds, loadPage, element);
  const pageLabel = page ? page.title || browserPageHost(page.url) : "";
  return (
    <div
      ref={setElement}
      data-tool-group=""
      data-browser-activity={group.browser ? "" : undefined}
      className="min-w-0 rounded-md border border-border/40 bg-card"
    >
      <Button
        data-tool-group-heading=""
        type="button"
        variant="ghost"
        className="h-auto min-h-8 w-full justify-start gap-1.5 rounded-md px-2 py-1.5 text-left leading-5 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60 [&>svg]:size-3"
        onClick={(event) => {
          manuallyToggled.current = true;
          anchoredChange(event.currentTarget, () => setOpen(!expanded));
        }}
        aria-expanded={expanded}
        aria-controls={detailsId}
      >
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
          {label}
          {pageLabel && (
            <span data-browser-activity-page="" className="font-normal" title={page?.url}>
              {" · " + pageLabel}
            </span>
          )}
        </span>
      </Button>
      <div
        data-tool-group-content=""
        id={detailsId}
        hidden={!expanded && !group.browser}
        className={expanded || group.browser ? "flex min-w-0 flex-col gap-0.5 px-1 pb-1" : "hidden"}
      >
        {expanded && page?.thumbnail && (
          <img
            data-browser-activity-thumbnail=""
            alt={t("chat.browserActivity.title")}
            className="mx-1 mb-1 max-w-[152px] rounded border border-border"
            src={"data:image/jpeg;base64," + page.thumbnail}
          />
        )}
        {(expanded || group.browser) &&
          group.items.map((it) => {
            if (it.kind === "tool") {
              if (!expanded && !browserActivityNeedsAttention(it.result)) return null;
              return (
                <ToolCard key={it.id} message={it} turnEpoch={turnEpoch} {...attachmentContext} />
              );
            }
            // thinking — the only non-tool item a tool_group can hold.
            return expanded && <ThinkingMessageView key={it.id} message={it} />;
          })}
      </div>
    </div>
  );
}

export const ToolGroupCard = memo(ToolGroupCardImpl);

function isHandoffItem(item: ToolGroup["items"][number]): boolean {
  if (item.kind !== "tool") return false;
  if (item.result?.startsWith("Browser handoff: ")) return true;
  if (item.argsLive?.action === "request_takeover") return true;
  try {
    return (JSON.parse(item.args) as { action?: unknown }).action === "request_takeover";
  } catch {
    return false;
  }
}

function browserPageHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
