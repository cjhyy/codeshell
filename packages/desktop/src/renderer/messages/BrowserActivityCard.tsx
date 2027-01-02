import React, { memo, useCallback, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Globe, LoaderCircle } from "lucide-react";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import {
  browserActivityNeedsAttention,
  readBrowserTakeover,
  useBrowserActivityPage,
} from "@cjhyy/code-shell-web";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BrowserToolCard } from "../tool-cards/BrowserToolCard";
import type { AttachmentContext } from "../tool-cards/attachments";
import { browserPageHost } from "../tool-cards/browserPage";
import {
  useBrowserTakeover,
  type BrowserTakeoverAction,
  type BrowserTakeoverView,
} from "../tool-cards/useBrowserTakeover";
import { useAnchoredLayoutChange } from "../chat/TranscriptScrollContext";
import { useT, type TFunction } from "../i18n/I18nProvider";
import type { ToolMessage } from "../types";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { ThinkingMessageView } from "./ThinkingMessageView";
import { isBrowserHandoffTool, type ToolGroup } from "./streamGroups";

interface Props extends AttachmentContext {
  group: ToolGroup;
  turnEpoch?: number;
}

type ActivityState =
  | "running"
  | "waiting"
  | "returned"
  | "cancelled"
  | "lost"
  | "failed"
  | "completed";

function stringArg(message: ToolMessage, key: string): string | undefined {
  const live = message.argsLive?.[key];
  if (typeof live === "string") return live;
  try {
    const value = (JSON.parse(message.args) as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function activityState(
  tools: ToolMessage[],
  handoffTool: ToolMessage | undefined,
  handoff: BrowserTakeoverView | undefined,
): ActivityState {
  if (tools.some((tool) => tool.status === "running" || tool.status === "queued")) return "running";
  if (handoff?.state === "waiting") return "waiting";
  const last = tools[tools.length - 1];
  if (last && (last.status === "failed" || last.error)) return "failed";
  if (handoff && last === handoffTool) return handoff.state;
  return "completed";
}

function stateLabel(t: TFunction, state: ActivityState): string {
  switch (state) {
    case "waiting":
    case "returned":
    case "cancelled":
    case "lost":
      return t(`chat.browserHandoff.${state}`);
    default:
      return t(`chat.browserActivity.${state}`);
  }
}

function primaryLabel(t: TFunction, reason: BrowserTakeoverReceipt["reason"]): string {
  if (reason === "login") return t("chat.browserHandoff.openLogin");
  if (reason === "verification") return t("chat.browserHandoff.openVerification");
  return t("chat.browserHandoff.open");
}

/**
 * One browser task as one card (Codex-style): a globe, the page's short title,
 * a neutral status and a disclosure arrow on a single line. A waiting handoff
 * shows its actions directly under that line; once returned or cancelled the
 * card is that line again. Navigation, observations, the assistant's progress
 * narration and tool details live in the expanded body.
 */
function BrowserActivityCardImpl({ group, turnEpoch, ...attachmentContext }: Props) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const headingRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const anchoredChange = useAnchoredLayoutChange();
  const sessionId = attachmentContext.sessionId;

  const tools = useMemo(
    () => group.items.filter((item): item is ToolMessage => item.kind === "tool"),
    [group.items],
  );
  const handoffTool = tools.find(isBrowserHandoffTool);
  const recorded = handoffTool ? readBrowserTakeover(handoffTool.result) : undefined;
  const { view: handoff, pending, error, act } = useBrowserTakeover(recorded, sessionId);

  // A handoff usually hands over a sign-in, verification or personal-details
  // form: never request that activity's Host preview, including old records.
  const finishedIds = handoffTool
    ? []
    : tools.filter((tool) => tool.status !== "running").map((tool) => tool.id);
  const [element, setElement] = useState<HTMLElement | null>(null);
  const loadPage = useCallback(
    (ids: string[]) =>
      sessionId ? window.codeshell.browserActivity(sessionId, ids) : Promise.resolve(null),
    [sessionId],
  );
  const page = useBrowserActivityPage(sessionId ?? "", finishedIds, loadPage, element);

  let lastUrl: string | undefined;
  for (const tool of tools) lastUrl = stringArg(tool, "url") ?? lastUrl;
  const url = handoff?.url || page?.url || lastUrl;
  const title =
    handoff?.title || page?.title || browserPageHost(url) || t("chat.browserActivity.title");
  const state = activityState(tools, handoffTool, handoff);
  const waiting = state === "waiting" && handoff !== undefined;

  async function run(action: BrowserTakeoverAction) {
    const next = await act(action);
    // The action row disappears once settled: keep focus on the same card.
    if (next && next.state !== "waiting") {
      const active = document.activeElement;
      if (!active || active === document.body || actionsRef.current?.contains(active))
        headingRef.current?.focus();
    }
  }

  const attention = tools.filter(
    (tool) => !isBrowserHandoffTool(tool) && browserActivityNeedsAttention(tool.result),
  );

  return (
    <section
      ref={setElement}
      data-tool-group=""
      data-browser-activity=""
      data-browser-state={state}
      data-browser-handoff={handoff?.state}
      aria-label={t("chat.browserActivity.title")}
      className={cn(
        "my-1 min-w-0 max-w-full rounded-lg border bg-card",
        waiting ? "border-primary/40" : "border-border/60",
      )}
    >
      <Button
        ref={headingRef}
        data-tool-group-heading=""
        type="button"
        variant="ghost"
        className="h-auto min-h-9 w-full min-w-0 justify-start gap-2 rounded-lg px-3 py-2 text-left font-normal focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60"
        onClick={(event) => anchoredChange(event.currentTarget, () => setOpen(!open))}
        aria-expanded={open}
        aria-controls={detailsId}
      >
        <Globe aria-hidden size={14} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={url || undefined}>
          {title}
        </span>
        <span
          role="status"
          className={cn(
            "flex shrink-0 items-center gap-1 text-xs",
            waiting ? "font-medium text-primary" : "text-muted-foreground",
          )}
        >
          {state === "running" && (
            <LoaderCircle
              aria-hidden
              size={12}
              className="animate-spin motion-reduce:animate-none"
            />
          )}
          {stateLabel(t, state)}
        </span>
        {open ? (
          <ChevronDown aria-hidden size={14} className="shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight aria-hidden size={14} className="shrink-0 text-muted-foreground" />
        )}
      </Button>
      {waiting && (
        <div ref={actionsRef} className="flex min-w-0 flex-col gap-2 px-3 pb-2.5 pl-9">
          <p className="m-0 text-xs text-muted-foreground">
            {t(`chat.browserHandoff.${handoff.reason}`)}
          </p>
          {sessionId && (
            <div className="flex min-w-0 flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="solid"
                disabled={pending}
                onClick={() => void run("open")}
              >
                {primaryLabel(t, handoff.reason)}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => void run("return")}
              >
                {t("chat.browserHandoff.finish")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() => void run("cancel")}
              >
                {t("chat.browserHandoff.cancel")}
              </Button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="m-0 px-3 pb-2 pl-9 text-xs text-status-err">
          {error}
        </p>
      )}
      {!open && attention.length > 0 && (
        <div className="flex min-w-0 flex-col px-1 pb-1">
          {attention.map((tool) => (
            <BrowserToolCard key={tool.id} message={tool} sessionId={sessionId} inActivity />
          ))}
        </div>
      )}
      <div
        id={detailsId}
        data-tool-group-content=""
        hidden={!open}
        className="min-w-0 flex-col gap-0.5 border-t border-border/50 px-1 py-1 [&:not([hidden])]:flex"
      >
        {open && page?.thumbnail && (
          <img
            data-browser-activity-thumbnail=""
            alt={t("chat.browserActivity.title")}
            className="mx-2 my-1 max-w-[152px] rounded border border-border"
            src={"data:image/jpeg;base64," + page.thumbnail}
          />
        )}
        {open &&
          group.items.map((item) => {
            if (item.kind === "tool")
              return (
                <BrowserToolCard
                  key={item.id}
                  message={item}
                  sessionId={sessionId}
                  turnEpoch={turnEpoch}
                  inActivity
                />
              );
            if (item.kind === "assistant")
              return item.text ? (
                <div key={item.id} className="cs-process-narration px-2">
                  <StreamingMarkdown
                    text={item.text}
                    done={item.done}
                    cwd={attachmentContext.cwd ?? null}
                    sessionId={sessionId}
                    sessionMainRootId={attachmentContext.sessionMainRootId}
                    rootStatus={attachmentContext.rootStatus}
                  />
                </div>
              ) : null;
            return <ThinkingMessageView key={item.id} message={item} />;
          })}
      </div>
    </section>
  );
}

export const BrowserActivityCard = memo(BrowserActivityCardImpl);
