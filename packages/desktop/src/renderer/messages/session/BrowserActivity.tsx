import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Globe } from "lucide-react";
import { browserHandoff } from "@cjhyy/code-shell-core/browser/session";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { useT } from "../../i18n/I18nProvider";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";
import { useScope, itemKey, linkClass } from "./scope";
import { browserStep, handoff, type Step } from "./browserGroups";

function useOwner() {
  const { identity, view, actions, active, browserReady } = useScope();
  const peer =
    browserReady && actions.browser?.hostId === identity.hostId ? actions.browser : undefined;
  function current(...steps: Step[]) {
    if (!active()) return false;
    const state = view.state;
    if (state.phase !== "ready" || state.syncing) return false;
    const pending = new Set(steps.map((s) => JSON.stringify(version(s))));
    for (const item of state.visibleItems) {
      if (browserStep(item)) pending.delete(JSON.stringify(version(item)));
      if (!pending.size) return true;
    }
    return false;
  }
  return { peer, sessionId: identity.sessionId, current };
}

function displayTitle(value: unknown) {
  if (typeof value !== "string" || value.length > 512) return;
  const title = value.trim();
  if (!title || URL.canParse(title)) return;
  return title;
}

function usePage(steps: Step[], open: boolean) {
  const { peer, sessionId, current } = useOwner();
  const [title, setTitle] = useState<string>();
  const [thumbnail, setThumbnail] = useState<string>();
  const key = JSON.stringify(steps.map(version));
  const permission = useRef(0);
  useLayoutEffect(() => {
    setTitle(undefined);
    if (!peer?.title || !steps.length || !current(...steps)) return;
    const request = ++permission.current;
    void peer
      .title(
        sessionId,
        steps.map((s) => s.toolCallId),
      )
      .then(
        (value) => {
          if (request === permission.current && current(...steps)) setTitle(displayTitle(value));
        },
        () => {},
      );
    return () => {
      permission.current++;
    };
  }, [key, peer, sessionId]);
  useLayoutEffect(() => {
    setThumbnail(undefined);
    if (!peer || !open || !steps.length || !current(...steps)) return;
    let live = true;
    void peer
      .page(
        sessionId,
        steps.map((s) => s.toolCallId),
      )
      .then(
        (page) => {
          if (live && current(...steps) && page?.thumbnail && page.thumbnail.length <= 32000)
            setThumbnail(page.thumbnail);
        },
        () => {
          if (live) {
            permission.current++;
            setTitle(undefined);
          }
        },
      );
    return () => {
      live = false;
    };
  }, [key, open, peer, sessionId]);
  return { title, thumbnail };
}

type Receipt = NonNullable<Step["browser"]["takeover"]>;
function useHandoff(step: Step | undefined, heading: React.RefObject<HTMLButtonElement | null>) {
  const { peer, sessionId, current } = useOwner();
  const { t, lang } = useT();
  const receipt = step?.browser.takeover;
  const key = step && JSON.stringify(version(step));
  const [verified, set] = useState<{ state: Receipt["state"]; title?: string }>();
  const actions = useRef<HTMLDivElement>(null);
  const execute = useRef<(action: "open" | "return" | "cancel") => void>(undefined);
  const [pending, setPending] = useState(false);
  useLayoutEffect(() => {
    setPending(false);
    set(undefined);
    if (!step || !receipt || !peer || !current(step)) return;
    let live = true,
      revision = 0,
      busy = false;
    let timer: ReturnType<typeof setTimeout>;
    const valid = () => live && current(step);
    function restoreFocus() {
      if (actions.current?.contains(document.activeElement))
        heading.current?.focus({ preventScroll: true });
    }
    const read = async (action: "status" | "open" | "return" | "cancel") => {
      if (!valid() || busy) return;
      clearTimeout(timer);
      const sequence = ++revision;
      if (action !== "status") {
        busy = true;
        setPending(true);
      }
      try {
        const result = await peer.takeover(sessionId, receipt.id, action);
        if (!valid() || revision !== sequence) return;
        if (
          !result ||
          result.id !== receipt.id ||
          result.reason !== receipt.reason ||
          !["waiting", "returned", "cancelled"].includes(result.state) ||
          (receipt.state !== "waiting" && result.state !== receipt.state)
        ) {
          restoreFocus();
          set(undefined);
          execute.current = undefined;
          return;
        }
        const title = displayTitle(result.title);
        set((previous) => ({ state: result.state, title: previous?.title ?? title }));
        if (result.state !== "waiting") {
          restoreFocus();
          execute.current = undefined;
          return;
        }
        execute.current = (a) => void read(a);
      } catch {
        if (!valid() || revision !== sequence) return;
        restoreFocus();
        set(undefined);
        execute.current = undefined;
      } finally {
        if (valid() && revision === sequence) {
          busy = false;
          setPending(false);
        }
      }
      if (valid() && revision === sequence) timer = setTimeout(() => void read("status"), 1200);
    };
    void read("status");
    return () => {
      live = false;
      // The journal can settle the receipt before the IPC reply.
      restoreFocus();
      clearTimeout(timer);
      execute.current = undefined;
    };
  }, [peer, sessionId, key]);
  if (!receipt) return;
  const recorded = browserHandoff(step!)!.state;
  const state = recorded === "waiting" ? verified?.state : recorded;
  const waiting = state === "waiting" && !!peer;
  const open =
    receipt.reason === "login"
      ? "openLogin"
      : receipt.reason === "verification"
        ? "openVerification"
        : "open";
  const labels = { open, return: "finish", cancel: "cancel" } as const;
  return {
    title: verified?.title,
    settled: state !== undefined && state !== "waiting",
    status: (
      <span
        role="status"
        data-handoff={state ?? "inactive"}
        className="shrink-0 text-muted-foreground"
      >
        {state ? t(`chat.browserHandoff.${state}`) : lang === "zh" ? "当前不可操作" : "Unavailable"}
      </span>
    ),
    buttons: waiting && (
      <div className="flex flex-wrap items-center gap-2 px-3 pb-2" ref={actions}>
        <span>{t(`chat.browserHandoff.${receipt.reason}`)}</span>
        {(["open", "return", "cancel"] as const).map((action) => (
          <button
            type="button"
            key={action}
            data-handoff-action={action}
            aria-disabled={pending}
            className={linkClass}
            onClick={() => execute.current?.(action)}
          >
            {t(`chat.browserHandoff.${labels[action]}`)}
          </button>
        ))}
      </div>
    ),
  };
}

function label(step: Step, zh: boolean) {
  const { operation, code, downloads } = step.browser;
  const names: Record<string, string> = zh
    ? {
        navigate: "打开页面",
        snapshot: "读取页面",
        click: "点击",
        vision: "查看截图",
        image: "查看图片",
        request_takeover: "人工接管",
        scroll: "滚动",
        download: "下载",
        read: "读取正文",
        wait: "等待",
        extract: "提取链接",
        observe: "观察页面",
        act: "操作页面",
        inspect: "检查页面",
        dom: "检查元素",
        console: "查看控制台",
        network: "查看网络记录",
        performance: "查看性能",
        stop: "停止检查",
        download_status: "查看下载状态",
        wait_download: "等待下载",
        cancel_download: "取消下载",
        upload: "上传",
        accept_dialog: "确认对话框",
        dismiss_dialog: "关闭对话框",
        set_value: "填写表单",
        type_text: "输入文字",
        steps: "连续操作",
        select: "选择",
        press_key: "按键",
        hover: "悬停",
        resume_control: "恢复控制",
        list_tabs: "查看标签页",
        switch_tab: "切换标签页",
      }
    : {};
  return [
    operation === "download" && downloads?.length
      ? undefined
      : (names[operation] ?? operation.replaceAll("_", " ")),
    code && code !== "OK" ? code : undefined,
    ...(downloads ?? []).map((d) =>
      zh
        ? {
            running: "下载中",
            pending: "等待下载",
            completed: "下载完成",
            failed: "下载失败",
            cancelled: "下载已取消",
          }[d.state]
        : "Download " + d.state,
    ),
  ]
    .filter(Boolean)
    .join(" · ");
}
const version = (s: Step) => [
  itemKey(s),
  s.toolCallId,
  s.ordinal,
  s.updatedOrdinal,
  s.browser.operation,
  s.browser.takeover?.id,
  s.browser.takeover?.reason,
  s.browser.takeover?.state,
];

export function BrowserActivity({
  items,
  children,
}: {
  items: SessionItem[];
  children: (item: SessionItem) => React.ReactNode;
}) {
  const { t, lang } = useT(),
    id = useId(),
    anchor = useAnchoredLayoutChange();
  const [open, toggle] = useState(false);
  const heading = useRef<HTMLButtonElement>(null);
  const steps = items.filter(browserStep),
    first = steps[0]!,
    hand = steps.find(handoff);
  const running = steps.some((i) => i.status === "inProgress");
  const failed = steps.some(
    (i) =>
      i.status === "failed" ||
      i.status === "declined" ||
      i.browser.downloads?.some((d) => d.state === "failed"),
  );
  const previews =
    hand || running
      ? []
      : steps
          .filter((i) => i.status === "completed" && !i.parentItemId && i.toolCallId.length <= 256)
          .slice(-32);
  const page = usePage(previews, open);
  const transfer = useHandoff(hand, heading);
  const title = transfer?.title ?? (!hand ? page.title : undefined);
  const important = steps.filter(
    (i) =>
      i.uiVisibility === "full" ||
      i.browser.milestone ||
      i.status === "failed" ||
      i.status === "declined",
  );
  return (
    <section
      className="mx-4 min-w-0 rounded-lg border border-border/60 bg-card text-xs"
      data-browser-card={first.itemId}
    >
      <button
        type="button"
        data-browser-toggle=""
        className="flex w-full min-w-0 items-center gap-2 rounded-lg p-3 text-left hover:bg-muted/50 focus-visible:ring-2"
        ref={heading}
        aria-expanded={open}
        aria-controls={id}
        onClick={(e) => anchor(e.currentTarget, () => toggle(!open))}
      >
        <Globe size={15} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium">
          {title || t(hand ? "chat.browserHandoff.title" : "chat.browserActivity.title")} ·{" "}
          {steps.length}
        </span>
        {transfer?.status ?? (
          <span className={failed ? "text-status-err" : "text-muted-foreground"}>
            {t(`chat.browserActivity.${failed ? "failed" : running ? "running" : "completed"}`)}
          </span>
        )}
        <ChevronRight size={14} className={open ? "rotate-90" : ""} />
      </button>
      {transfer?.buttons}
      {!open && (!transfer?.settled || failed) && important.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pb-2 text-muted-foreground">
          {important.map((step) => (
            <span
              className="[overflow-wrap:anywhere]"
              data-browser-step={step.itemId}
              key={itemKey(step)}
            >
              {label(step, lang === "zh")}
            </span>
          ))}
        </div>
      )}
      <div id={id} hidden={!open} className="min-w-0 space-y-2 px-3 pb-2">
        {open && (
          <>
            {!!previews.length && page.thumbnail && (
              <img
                data-browser-preview=""
                alt=""
                className="mx-auto max-h-48 max-w-full rounded-md"
                src={"data:image/jpeg;base64," + page.thumbnail}
              />
            )}
            {items.map((item) => (
              <div key={itemKey(item)}>
                {browserStep(item) && (
                  <p data-browser-step={item.itemId} className="mb-1 [overflow-wrap:anywhere]">
                    {label(item, lang === "zh")}
                  </p>
                )}
                {children(
                  browserStep(item) && item.browser.takeover
                    ? { ...item, result: undefined, summary: undefined }
                    : item,
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
