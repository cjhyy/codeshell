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
  const page = useBrowserActivityPage(
    detailScope,
    group.items.filter((item) => item.done).map((item) => item.id),
    loadPage,
    element,
  );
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
      </button>
      {group.summary && <p className="message-tool-summary">{group.summary}</p>}
      {page && (
        <div className="browser-activity-page">
          <strong>{page.title || page.url}</strong>
          {page.title && <span>{page.url}</span>}
          {page.thumbnail && (
            <img alt="浏览器页面缩略图" src={"data:image/jpeg;base64," + page.thumbnail} />
          )}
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
