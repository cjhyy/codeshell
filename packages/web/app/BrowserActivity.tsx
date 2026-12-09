import React from "react";
import {
  useBrowserActivityPage,
  type BrowserActivityLoader,
} from "../src/hooks/useBrowserActivityPage.js";
import { browserActivityNeedsAttention } from "../src/lib/browser-activity.js";
import { ToolMessage } from "./MessageContent.js";
import type { BrowserActivityGroup } from "./processActivityProjection.js";
import type { HistoryDetailLoader } from "./workbench-types.js";

export function BrowserActivity({
  group,
  detailScope,
  running,
  loadHistoryDetail,
  reloadHistory,
  loadPage,
}: {
  group: BrowserActivityGroup;
  detailScope: string;
  running: boolean;
  loadPage?: BrowserActivityLoader;
  loadHistoryDetail?: HistoryDetailLoader;
  reloadHistory?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const body = React.useId();
  const [element, setElement] = React.useState<HTMLElement | null>(null);
  // A handoff names its own page and usually hands over a sign-in or
  // verification form: never request that activity's Host preview.
  const handoff = group.items.some(
    (item) =>
      !!item.browserTakeover ||
      item.result?.startsWith("Browser handoff: ") ||
      item.args?.action === "request_takeover",
  );
  const page = useBrowserActivityPage(
    detailScope,
    handoff ? [] : group.items.filter((item) => item.done).map((item) => item.id),
    loadPage,
    element,
  );
  const pageLabel = page ? page.title || pageHost(page.url) : "";
  return (
    <section
      ref={setElement}
      className="message-tool-card browser-activity"
      aria-label="浏览器活动"
    >
      <button
        type="button"
        className="message-tool-heading"
        aria-expanded={open}
        aria-controls={body}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="message-tool-name">浏览器活动</span>
        {pageLabel && (
          <span className="message-tool-summary" title={page?.url}>
            {pageLabel}
          </span>
        )}
      </button>
      {open && page?.thumbnail && (
        <div className="browser-activity-page">
          <img alt="浏览器页面缩略图" src={"data:image/jpeg;base64," + page.thumbnail} />
        </div>
      )}
      <div id={body} className="message-tool-group-items">
        {group.items.map((item) => (
          <div
            key={item.id}
            hidden={!open && !(item.browserTakeover || browserActivityNeedsAttention(item.result))}
          >
            <ToolMessage
              item={item}
              running={running}
              detailScope={detailScope}
              loadHistoryDetail={loadHistoryDetail}
              reloadHistory={reloadHistory}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

function pageHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
