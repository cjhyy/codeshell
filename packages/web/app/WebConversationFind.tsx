import React from "react";
import { isImeComposing } from "./composer-input.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";

// Search the rendered messages, not hidden tool payloads, attachment actions or
// unrequested history. Ranges keep the Markdown tree under React's ownership.
function matches(list: HTMLElement, query: string) {
  const ranges: Range[] = [];
  if (!query) return ranges;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  for (const message of list.querySelectorAll(".msg.user, .msg.assistant")) {
    const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest("button, .message-actions, [hidden], [aria-hidden=true]"))
        continue;
      for (const match of (node.textContent ?? "").matchAll(pattern)) {
        const range = new Range();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        if (range.getClientRects().length) ranges.push(range);
      }
    }
  }
  return ranges;
}

export function WebConversationFind({
  inputRef,
  listRef,
  pauseFollowing,
  onClose,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  listRef: React.RefObject<HTMLDivElement | null>;
  pauseFollowing: () => void;
  onClose: () => void;
}) {
  const { translate: t } = useWorkbenchLanguage();
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<Range[]>([]);
  const [selected, select] = React.useState(0);
  const index = Math.max(0, Math.min(selected, results.length - 1));
  const move = (step: number) => {
    if (results.length) select((index + step + results.length) % results.length);
  };
  React.useLayoutEffect(() => {
    const opener = document.activeElement;
    const input = inputRef.current;
    input?.focus();
    return () => {
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        input?.closest("[role=search]")?.contains(document.activeElement)
      )
        opener.focus({ preventScroll: true });
    };
  }, [inputRef]);
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let frame = 0;
    const update = () => {
      const next = matches(list, query.trim());
      setResults(next);
      if (typeof Highlight !== "undefined") {
        const group = new Highlight();
        for (const range of next) group.add(range);
        CSS.highlights.set("cs-find", group);
      }
    };
    update();
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    if (query.trim())
      observer.observe(list, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      CSS.highlights?.delete("cs-find");
    };
  }, [query, listRef]);
  const last = React.useRef<
    | {
        node: Node;
        offset: number;
        query: string;
        width: number;
        height: number;
      }
    | undefined
  >(undefined);
  React.useLayoutEffect(() => {
    const list = listRef.current;
    const result = results[index];
    if (!list || !result) {
      last.current = undefined;
      return;
    }
    const message = result.startContainer.parentElement?.closest(".msg");
    const reveal = () => {
      if (!list.contains(result.startContainer)) return;
      const node = result.startContainer;
      const offset = result.startOffset;
      const { clientWidth: width, clientHeight: height } = list;
      const prev = last.current;
      if (
        prev &&
        prev.node === node &&
        prev.offset === offset &&
        prev.query === query &&
        prev.width === width &&
        prev.height === height
      )
        return;
      last.current = { node, offset, query, width, height };
      const rect = result.getBoundingClientRect();
      // A match can be on the correct line but outside a code block or wide table.
      const block = node.parentElement?.closest<HTMLElement>("pre, .message-table-scroll");
      if (block && block.scrollWidth > block.clientWidth) {
        const bounds = block.getBoundingClientRect();
        if (rect.left < bounds.left || rect.right > bounds.right) {
          block.scrollLeft += rect.left - bounds.left - 12;
        }
      }
      if (list.scrollHeight > height) {
        pauseFollowing();
        list.scrollTop += rect.top - list.getBoundingClientRect().top - height * 0.4;
      }
    };
    reveal();
    // A phone keyboard may resize the list after a match was selected.
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    if (typeof Highlight !== "undefined") CSS.highlights.set("cs-current", new Highlight(result));
    else message?.classList.add("find-current");
    return () => {
      observer.disconnect();
      CSS.highlights?.delete("cs-current");
      message?.classList.remove("find-current");
    };
  }, [results, index, listRef, pauseFollowing, query]);
  return (
    <div
      role="search"
      aria-label={t("findInChat")}
      className="web-find"
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
        if (e.key === "Enter" && e.target === inputRef.current) {
          e.preventDefault();
          move(e.shiftKey ? -1 : 1);
        }
      }}
    >
      <WorkbenchIcon name="search" />
      <input
        ref={inputRef}
        value={query}
        aria-label={t("findInChat")}
        placeholder={t("findVisibleMessages")}
        onChange={(e) => {
          setQuery(e.target.value);
          select(0);
        }}
      />
      <span role="status">
        {query.trim()
          ? results.length
            ? index + 1 + " / " + results.length
            : t("noTextMatch")
          : ""}
      </span>
      <button
        className="icon-button"
        aria-label={t("previousMatch")}
        disabled={!results.length}
        onClick={() => move(-1)}
      >
        ↑
      </button>
      <button
        className="icon-button"
        aria-label={t("nextMatch")}
        disabled={!results.length}
        onClick={() => move(1)}
      >
        ↓
      </button>
      <button className="icon-button" aria-label={t("close")} onClick={onClose}>
        ×
      </button>
    </div>
  );
}
