import { useEffect, useState } from "react";
import type { BrowserActivityPage } from "../lib/browser-activity.js";

export type BrowserActivityLoader = (ids: string[]) => Promise<BrowserActivityPage | null>;

/** Request a bounded recent preview when this activity comes into view. */
export function useBrowserActivityPage(
  scope: string,
  ids: readonly string[],
  load: BrowserActivityLoader | undefined,
  element: HTMLElement | null,
) {
  const key = JSON.stringify(ids.slice(-32));
  const [view, setView] = useState<{ scope: string; page: BrowserActivityPage | null }>();
  useEffect(() => {
    const selection: string[] = JSON.parse(key);
    if (!load || !selection.length || !element) return;
    let live = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const read = async (retry: number) => {
      try {
        const page = await load(selection);
        if (!live) return;
        if (page) {
          setView({ scope, page });
          return;
        }
      } catch {
        if (!live) return;
      }
      if (retry < 2) timeout = setTimeout(() => void read(retry + 1), 400 * (retry + 1));
      else setView({ scope, page: null });
    };
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer?.disconnect();
            void read(0);
          })
        : undefined;
    if (observer) observer.observe(element);
    else void read(0);
    return () => {
      live = false;
      observer?.disconnect();
      clearTimeout(timeout);
    };
  }, [scope, key, load, element]);
  return view?.scope === scope ? view.page : null;
}
