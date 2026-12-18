// Passed as data to the self-contained frame functions. Match HTML tokens,
// never the label, placeholder, accessible name or user-entered value.
export const manualFieldSelector = [
  'input[type="password" i]',
  ...[
    "current-password",
    "new-password",
    "one-time-code",
    "cc-name",
    "cc-given-name",
    "cc-additional-name",
    "cc-family-name",
    "cc-number",
    "cc-exp",
    "cc-exp-month",
    "cc-exp-year",
    "cc-csc",
    "cc-type",
  ].map((token) => `[autocomplete~="${token}" i]`),
].join(",");

/** Runs in the target frame immediately before physical input. */
export function inspectInputTarget(
  target: Element | null,
  selector: string,
  mode: "target" | "focus" | "pointer",
  ...protectedNodes: Element[]
) {
  const manual = (el: Element) =>
    protectedNodes.includes(el) ||
    !!el.closest(selector) ||
    !!el.closest("label")?.control?.matches(selector);
  if (target) {
    if (!target.isConnected || target.ownerDocument !== document) return "stale";
    if (manual(target)) return "manual";
  }
  if (mode === "focus") {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active && manual(active)) return "manual";
    // An unscoped key must not enter a child document with unknown focus.
    if (!active || (target ? active !== target : active.matches("iframe,frame"))) return "lost";
  }
  if (mode === "pointer" && target) {
    const rect = target.getBoundingClientRect();
    const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
    const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (hit && manual(hit)) return "manual";
    if (!hit || (!target.contains(hit) && hit.getRootNode() === target.getRootNode()))
      return "lost";
  }
  return true;
}

/** These functions run in the target frame. Keep them self-contained. */
export function collectPageNodes({
  mode,
  selector: manualSelector,
  cap,
  mediaLimits,
  seenMedia = [],
}: {
  mode: "interactive" | "media";
  selector: string;
  cap: number;
  mediaLimits?: Record<"link" | "image" | "video", number>;
  seenMedia?: string[];
}) {
  const nodes: Element[] = [];
  const metadata: Array<{
    role: string;
    name: string;
    value?: string;
    sensitive?: boolean;
    kind?: "link" | "image" | "video";
    url?: string;
  }> = [];
  let truncated = false;
  const seen = new Set(seenMedia);
  const counts = { link: 0, image: 0, video: 0 };
  const interactiveRoles = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "checkbox",
    "radio",
    "combobox",
    "listbox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "tab",
    "switch",
    "slider",
    "option",
    "spinbutton",
  ]);
  const selector =
    mode === "media"
      ? "a[href],img,video,video source"
      : "a[href],button,input:not([type=hidden]),textarea,select,summary,[contenteditable],[role],[tabindex],canvas";
  const clean = (text: string | null | undefined) =>
    (text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const safeText = (node: Element | null, omitControls = false) => {
    if (!node || node.closest(manualSelector)) return "";
    const exclude = omitControls ? `input,textarea,select,${manualSelector}` : manualSelector;
    if (omitControls && node.matches(exclude)) return "";
    if (!node.querySelector(exclude)) return node.textContent ?? "";
    const copy = node.cloneNode(true) as Element;
    copy.querySelectorAll(exclude).forEach((field) => field.remove());
    return copy.textContent ?? "";
  };
  const visit = (root: Document | ShadowRoot) => {
    for (const element of root.querySelectorAll("*")) {
      if (nodes.length >= cap) {
        truncated = true;
        return;
      }
      if (element.matches(selector)) {
        if (mode === "media") {
          if (element.closest(manualSelector)) continue;
          const kind =
            element instanceof HTMLAnchorElement
              ? "link"
              : element instanceof HTMLImageElement
                ? "image"
                : "video";
          const rawUrl =
            element instanceof HTMLAnchorElement
              ? element.href
              : element instanceof HTMLImageElement
                ? element.currentSrc || element.src
                : (element as HTMLMediaElement).currentSrc || (element as HTMLMediaElement).src;
          if (rawUrl && !/^javascript:/i.test(rawUrl)) {
            // Retain an image handle/ref without serializing an inline response
            // body into the tool output. A bounded content id keeps distinct
            // inline images distinct when extraction deduplicates URLs.
            let url = rawUrl;
            if (/^data:/i.test(rawUrl)) {
              let hash = 2166136261;
              for (let index = 0; index < rawUrl.length; index++) {
                hash = Math.imul(hash ^ rawUrl.charCodeAt(index), 16777619);
              }
              const mime = rawUrl.slice(5, 85).split(/[;,]/)[0] || "text/plain";
              url = `inline:${mime};id=${(hash >>> 0).toString(16)}`;
            }
            const key = `${kind}:${url}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (counts[kind] >= (mediaLimits?.[kind] ?? Math.floor(cap / 3))) {
              truncated = true;
              continue;
            }
            counts[kind]++;
            nodes.push(element);
            metadata.push({
              kind,
              url,
              role: kind,
              name: clean(element instanceof HTMLImageElement ? element.alt : safeText(element)),
            });
          }
        } else {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden"
          ) {
            const tag = element.localName;
            const input = element instanceof HTMLInputElement ? element : undefined;
            const editable = element instanceof HTMLElement && element.isContentEditable;
            const editingHost = editable && !element.parentElement?.isContentEditable;
            const explicitRole = element.getAttribute("role")?.trim().split(/\s+/)[0];
            const nativeControl = element.matches(
              "a[href],button,input:not([type=hidden]),textarea,select,summary,canvas",
            );
            const focusable = element instanceof HTMLElement && element.tabIndex >= 0;
            if (
              !nativeControl &&
              !editingHost &&
              !focusable &&
              !interactiveRoles.has(explicitRole ?? "")
            ) {
              if (element.shadowRoot) visit(element.shadowRoot);
              continue;
            }
            const role =
              (interactiveRoles.has(explicitRole ?? "") ? explicitRole : undefined) ||
              (tag === "a"
                ? "link"
                : tag === "select"
                  ? "combobox"
                  : tag === "textarea" || editingHost
                    ? "textbox"
                    : input
                      ? ["checkbox", "radio", "range"].includes(input.type)
                        ? input.type === "range"
                          ? "slider"
                          : input.type
                        : ["button", "submit", "reset", "image"].includes(input.type)
                          ? "button"
                          : "textbox"
                      : tag === "canvas"
                        ? "canvas"
                        : "button");
            const sensitive =
              !!element.closest(manualSelector) ||
              !!element.closest("label")?.control?.matches(manualSelector);
            const labelled = element
              .getAttribute("aria-labelledby")
              ?.split(/\s+/)
              .map((id) => safeText(root.getElementById(id), sensitive))
              .join(" ");
            const form =
              element instanceof HTMLInputElement ||
              element instanceof HTMLTextAreaElement ||
              element instanceof HTMLSelectElement
                ? element
                : undefined;
            const name = clean(
              element.getAttribute("aria-label") ||
                labelled ||
                (form?.labels
                  ? Array.from(form.labels, (label) => safeText(label, sensitive)).join(" ")
                  : "") ||
                element.getAttribute("placeholder") ||
                element.getAttribute("title") ||
                (sensitive
                  ? ""
                  : element.querySelector(manualSelector)
                    ? safeText(element)
                    : (element as HTMLElement).innerText || element.textContent),
            );
            nodes.push(element);
            metadata.push({
              role,
              name,
              ...(sensitive ? { sensitive: true } : form ? { value: clean(form.value) } : {}),
            });
          }
        }
      }
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return { nodes, metadata, truncated };
}

/** Cross-origin frame contents are read through their own Puppeteer Frame. */
export function readFrameText(manualSelector: string): string {
  const roots: Array<Document | ShadowRoot> = [document];
  const text: string[] = [];
  for (let index = 0; index < roots.length; index++) {
    const root = roots[index]!;
    const content =
      root instanceof Document
        ? (root.querySelector("main,article,[role=main]") ?? root.body)
        : root;
    if (content && !(content instanceof Element && content.closest(manualSelector))) {
      // A detached clone avoids modifying the actual page or copying input values.
      const clone = document.createElement("div");
      for (const child of content.childNodes) clone.appendChild(child.cloneNode(true));
      clone.querySelectorAll(manualSelector).forEach((field) => field.remove());
      clone.querySelectorAll("p,div,li,br,h1,h2,h3,h4,h5,h6,tr,section").forEach((node) => {
        node.before("\n");
        node.after("\n");
      });
      clone
        .querySelectorAll("script,style,noscript,nav,header,footer,aside,svg,textarea,[hidden]")
        .forEach((node) => node.remove());
      text.push(clone.textContent ?? "");
    }
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot && !element.closest(manualSelector)) roots.push(element.shadowRoot);
    }
  }
  return text.join("\n");
}
