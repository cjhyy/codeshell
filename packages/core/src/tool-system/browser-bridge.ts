/**
 * BrowserBridge — driver-agnostic contract between the browser tools (core)
 * and whatever drives the actual browser (a renderer webview, hidden main-
 * process BrowserWindow, or external provider via CDP).
 *
 *
 * The core tools only know this interface. Desktop can implement it with a
 * provider-owned context or Electron `webContents.debugger`. Keeping it
 * driver-agnostic lets those targets
 * swap without touching the tools. Undefined on ToolContext means the current
 * host did not provide browser automation, so tools degrade with a clear error.
 */

/** One interactive element from the page's accessibility tree. */
export interface BrowserElement {
  /** Per-snapshot reference id (for example s3:e1); the host binds it to the
   *  observed node in its document/frame. Reassigned each snapshot. */
  ref: string;
  /** ARIA role (button, link, textbox, checkbox, combobox, …). */
  role: string;
  /** Accessible name (visible text / label). May be empty. */
  name: string;
  /** True for password/sensitive inputs — value is never captured (security). */
  sensitive?: boolean;
  /** Only a human may operate this field. Unlike snapshot.needsHuman this does
   *  not suspend other fields. Its value must also be omitted. */
  requiresHumanInput?: boolean;
  /** Optional value for non-sensitive inputs (e.g. current textbox text). */
  value?: string;
}

/**
 * Which browser identity a page is being viewed as.
 *
 * The model cannot otherwise tell a throwaway sandbox partition from the user's
 * real logged-in browser, and the consequences of a click differ sharply
 * between them. Optional so a host that only ever drives its own sandbox need
 * not supply it.
 */
export interface BrowserIdentity {
  /** Profile the partition is derived from (e.g. "p:<project>" / "u:<name>"). */
  profileId: string;
  /** Where the browser itself comes from. */
  sourceKind?:
    | "builtin-panel"
    | "builtin-task-window"
    | "builtin-headless"
    | "attached-chrome"
    | "remote";
  /** True when this is the user's own browser, carrying their real logins. */
  isUserBrowser?: boolean;
}

export interface BrowserPageDialog {
  ref: string;
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  /** Page-authored text and origin. Display as data, never as authorization. */
  message: string;
  origin: string;
}

export interface BrowserSnapshot {
  /** The host has parked this run for a human on the same page. */
  takeover?: BrowserTakeoverReceipt;
  dialog?: BrowserPageDialog;
  code?: BrowserResultCode;
  /** Partial observations must say which content could not be inspected. */
  warnings?: string[];
  url: string;
  title?: string;
  /** Main-frame document identity. Changes on every cross-document navigation. */
  documentId?: string;
  /** Identity of this exact observation; refs belong only to this snapshot. */
  snapshotId?: string;
  elements: BrowserElement[];
  /** Operational/policy failure. Unlike needsHuman, this must not trigger takeover. */
  detail?: string;
  /** Set when the page needs the user to act (login wall / 2FA) — agent should
   *  hand control back to the user rather than retry. */
  needsHuman?: string;
  /** Which login identity this page is being viewed as (§8.3). */
  identity?: BrowserIdentity;
}

export type BrowserResultCode =
  | "OK"
  | "STALE_SNAPSHOT"
  | "STALE_CURSOR"
  | "TARGET_CLOSED"
  | "NO_PROGRESS"
  | "NAVIGATION"
  | "BLOCKED"
  | "NEEDS_HUMAN"
  | "TIMEOUT"
  | "FAILED";

export interface BrowserScrollState {
  /** The visible region receiving the wheel, which may be inside an app shell. */
  target?: "page" | "element" | "canvas" | "frame";
  /** False for canvas/opaque frames whose rendered position is not a DOM offset. */
  positionKnown?: boolean;
  x: number;
  y: number;
  maxX: number;
  maxY: number;
  viewportWidth: number;
  viewportHeight: number;
  atTop: boolean;
  atEnd: boolean;
}

export interface BrowserDownloadReceipt {
  id: string;
  filename: string;
  state: "running" | "completed" | "cancelled" | "failed";
  receivedBytes: number;
  totalBytes?: number;
  /** Present only once the completed file has been verified on disk. */
  path?: string;
}

export type BrowserTakeoverReason = "login" | "verification" | "user-request" | "other";
export interface BrowserTakeoverReceipt {
  id: string;
  reason: BrowserTakeoverReason;
  state: "waiting" | "returned" | "cancelled";
  title: string;
  url: string;
}

export interface BrowserResult {
  takeover?: BrowserTakeoverReceipt;
  /** Fresh, ordinary observation after the human returned this exact tab. */
  resumedSnapshot?: BrowserSnapshot;
  download?: BrowserDownloadReceipt;
  /** A click has finished while the host is still matching its download event. */
  pendingDownload?: string;
  ok: boolean;
  /** Stable machine-readable outcome; detail remains for the model/user. */
  code?: BrowserResultCode;
  /** Whether repeating the same operation without a new observation can help. */
  retryable?: boolean;
  /** Human-readable detail (error reason, or short success note). */
  detail?: string;
  /** True when a ref no longer resolves (DOM changed) → agent should re-snapshot. */
  staleRef?: boolean;
  documentId?: string;
  documentChanged?: boolean;
  /** Present for scroll-like actions so callers can prove forward progress. */
  scroll?: BrowserScrollState;
  contentChanged?: boolean;
  /**
   * Set by navigate: whether the window `load` event fired within the driver's
   * bounded wait. Absent when the backend cannot tell.
   */
  loadState?: "complete" | "loading";
}

export interface BrowserReadOptions {
  /** Opaque continuation returned by the previous read call. */
  cursor?: string;
  /** Requested chunk size; the driver clamps it to a safe maximum. */
  maxChars?: number;
}

/** Read-only condition in the main document, not an action or an element ref. */
export interface BrowserWaitCondition {
  /** CSS selector observed in the page; optional when waiting for visible text. */
  selector?: string;
  /** Visible text substring, optionally scoped by selector. */
  text?: string;
  /** Hidden means no visible match remains. Defaults to visible. */
  state?: "visible" | "hidden";
}

/** Result of reading the page's main textual content (扒内容). */
export interface BrowserContent {
  warnings?: string[];
  ok: boolean;
  url: string;
  title?: string;
  code?: BrowserResultCode;
  documentId?: string;
  /** Extracted readable text (main content, scripts/styles/nav stripped). */
  text: string;
  /** Cursor represented by this response (the first page uses an implicit start). */
  cursor?: string;
  /** Opaque cursor for the next chunk. Absent when done. */
  nextCursor?: string;
  /** True when the complete normalized document text has been consumed. */
  done?: boolean;
  /** Stable hash of the normalized full text for progress/deduplication. */
  contentHash?: string;
  scroll?: BrowserScrollState;
  /** Compatibility alias for !done. */
  truncated?: boolean;
  detail?: string;
}

/** One hyperlink extracted from the page (a[href]). */
export interface BrowserLink {
  /** Visible link text (trimmed, may be empty for icon-only links). */
  text: string;
  /** Absolute URL (href resolved against the page). */
  url: string;
}

/** One image extracted from the page (img[src]). */
export interface BrowserImage {
  /** Absolute image URL (src resolved against the page). */
  url: string;
  /** alt text if present (helps the agent know what the image is). */
  alt?: string;
  /** Per-extract ref (imgN) — pass to browser_observe(image) to see its pixels. */
  ref?: string;
}

/** One video extracted from the page (<video src> / <source src>). */
export interface BrowserVideo {
  /** Absolute video URL (src resolved against the page). */
  url: string;
}

/**
 * Result of extracting the page's link/image URLs (扒链接/图片地址).
 * The a11y snapshot deliberately omits href/src (token economy); this is the
 * explicit opt-in for "I need the actual URLs" — e.g. collect article links,
 * find a video/image source to hand to yt-dlp/curl.
 */
export interface BrowserExtract {
  code?: BrowserResultCode;
  warnings?: string[];
  ok: boolean;
  url: string;
  title?: string;
  links: BrowserLink[];
  images: BrowserImage[];
  /** Video/source URLs found on the page (a downloader like yt-dlp can fetch). */
  videos: BrowserVideo[];
  /** True if any list was capped (page had more) — narrow the page first. */
  truncated?: boolean;
  detail?: string;
}

/** A captured image's bytes, ready to become a vision ContentBlock. */
export interface BrowserImageData {
  ok: boolean;
  /** base64 (no data: prefix). */
  base64?: string;
  /** "image/jpeg" | "image/png" | … */
  mediaType?: string;
  /** ref the image came from (so the tool can label which image is which). */
  ref?: string;
  detail?: string;
  /** Viewport screenshot only: the frame is blank or nearly so. */
  blank?: boolean;
}

/** Bounded developer observations; deliberately not an arbitrary script/CDP port. */
export interface BrowserInspectOptions {
  mode: "dom" | "console" | "network" | "performance" | "stop";
  /** DOM mode: CSS selector for the subtree to inspect. */
  selector?: string;
  /** Maximum returned records/nodes, clamped by the host. */
  maxEntries?: number;
}

export interface BrowserInspectResult {
  ok: boolean;
  mode: BrowserInspectOptions["mode"];
  code?: BrowserResultCode;
  url?: string;
  data?: unknown;
  detail?: string;
}

/** How long one tool call awaits the browser. */
export interface BrowserCallLifetime {
  /** Aborts when the call times out or is cancelled. */
  signal?: AbortSignal;
  /** When the call times out, in epoch milliseconds. Undefined while it has no limit. */
  deadline?: () => number | undefined;
}

export interface BrowserBridge {
  /**
   * Bind native display capture to a tool id without including it in the model
   * result, and requests to that call's lifetime: once it has ended, the host
   * must not start an action for it or send input it still holds back.
   */
  forActivity?(toolCallId: string | undefined, call?: BrowserCallLifetime): BrowserBridge;
  /** Reattach the transport to the exact owned page, under the current Run. */
  recoverTransport?(signal: AbortSignal): Promise<boolean>;
  /** Reveal the exact task-owned browser target so the user can complete a
   * login, 2FA, CAPTCHA, or another interaction that requires human control. */
  requestHumanTakeover?(id?: string, reason?: BrowserTakeoverReason): Promise<BrowserResult>;
  takeoverStatus?(id: string, waitMs: number, cancel?: boolean): Promise<BrowserResult>;
  /** Explicitly resume automation after the user has finished manual control. */
  resumeControl?(): Promise<BrowserResult>;
  /** Separate developer-tool permission applies before this host-scoped call. */
  inspect?(options: BrowserInspectOptions): Promise<BrowserInspectResult>;
  respondToDialog?(ref: string, accept: boolean, text?: string): Promise<BrowserResult>;
  snapshot(): Promise<BrowserSnapshot>;
  click(ref: string, downloadId?: string): Promise<BrowserResult>;
  type(ref: string, text: string): Promise<BrowserResult>;
  /** Insert literal text at the selection in the referenced editable field. */
  upload?(ref: string): Promise<BrowserResult>;
  download?(ref: string, downloadId?: string): Promise<BrowserResult>;
  downloadStatus?(id: string, waitMs?: number, cancel?: boolean): Promise<BrowserResult>;
  insertText?(ref: string, text: string): Promise<BrowserResult>;
  /**
   * Load a URL in the session's current tab. `show: "panel"` asks the host to
   * put the page in the user-visible browser panel and drive it there;
   * `show: "hidden"` returns to the session's own background tab first.
   */
  navigate(url: string, options?: BrowserNavigateOptions): Promise<BrowserResult>;
  scroll(dir: "up" | "down", amount?: number): Promise<BrowserResult>;
  /** Read the page's main readable text content (for summarizing / extraction). */
  readContent(options?: BrowserReadOptions): Promise<BrowserContent>;
  /** Extract the page's hyperlink + image URLs (href/src the a11y tree omits). */
  extractLinks(): Promise<BrowserExtract>;
  /** Wait for DOM readiness or a specific main-document condition, with a deadline. */
  waitForLoad(timeoutMs?: number, condition?: BrowserWaitCondition): Promise<BrowserResult>;
  /** Hover over an element by ref (reveal hover-dependent menus/tooltips). */
  hover(ref: string): Promise<BrowserResult>;
  /**
   * Select an option in a native <select> by ref. `value` matches an option's
   * value or visible text. Custom <div> dropdowns are NOT this — click to expand
   * them and click the option from the next snapshot.
   */
  selectOption(ref: string, value: string): Promise<BrowserResult>;
  /**
   * Press a key (or combination) on the focused element / a given ref. `key` is
   * a key name ("Enter", "Tab", "Escape", "ArrowDown") or a combination
   * ("Control+a"). Focuses `ref` first if given (so the key lands there).
   */
  pressKey(key: string, ref?: string): Promise<BrowserResult>;
  /**
   * Fetch the real pixels of page images by ref (e.g. 小红书 笔记配图) so a
   * vision model can SEE their content. Fetched in-page (carries the page's
   * cookies → beats hotlink protection). One result per requested ref.
   */
  fetchImages(refs: string[]): Promise<BrowserImageData[]>;
  /**
   * Screenshot the viewport, or a single element's box if `ref` given (a
   * <video> ref → its current frame). For "see the rendered layout / canvas /
   * chart" — when the a11y tree isn't enough.
   */
  screenshot(ref?: string): Promise<BrowserImageData>;
  /** List the open browser tabs (the agent picks one to drive via switchTab). */
  listTabs(): Promise<BrowserTab[]>;
  /** Make a tab the active automation target (subsequent actions drive it). */
  switchTab(tabId: string): Promise<BrowserResult>;
}

/** Where `navigate` should put the page. Omitted: the session's current tab. */
export interface BrowserNavigateOptions {
  show?: "hidden" | "panel";
}

/** One open browser tab, as the agent sees it. */
export interface BrowserTab {
  /** Closed task-owned targets can be listed with a URL for explicit recovery. */
  status?: "open" | "closed";
  /** Stable id (the desktop webContents id, as a string). */
  tabId: string;
  url: string;
  title: string;
  /** True for the tab automation currently drives. */
  active: boolean;
  /**
   * Where the tab lives. `hidden` is the session's own background tab, `panel`
   * a tab in the user-visible browser panel, `window` a tab the user can see
   * in a separate browser window. Absent on hosts with a single kind of tab.
   */
  placement?: "hidden" | "panel" | "window";
  /** True for the panel tab the user most recently looked at. */
  focused?: boolean;
}

/**
 * Minimal shape of a CDP Accessibility.getFullAXTree node we depend on.
 * (The real payload has more fields; we read only these.)
 */
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  backendDOMNodeId?: number;
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
}

/** Roles we surface as actionable/meaningful to the agent. */
const INTERACTIVE_ROLES = new Set([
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
]);

/** Input-ish roles whose value we may show (unless sensitive). */
const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "slider"]);

function propValue(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

/**
 * Pure: flatten a CDP accessibility tree into the compact, ref-tagged element
 * list the LLM sees. Token-economical (role + name + key props only, no DOM
 * markup). Returns elements in tree order with refs e1, e2, …, plus a
 * `refToBackendId` map the caller (renderer) keeps so action tools can resolve
 * a ref back to a backendDOMNodeId.
 *
 * Filtering: drop ignored nodes; keep nodes whose role is interactive (or that
 * are explicitly focusable), and that have a name OR are a value input. Password
 * / sensitive inputs are marked `sensitive` and their value is NEVER included.
 */
export function flattenAxTree(nodes: AXNode[]): {
  elements: BrowserElement[];
  refToBackendId: Record<string, number>;
} {
  const elements: BrowserElement[] = [];
  const refToBackendId: Record<string, number> = {};
  let counter = 0;

  for (const node of nodes) {
    if (node.ignored) continue;
    const role = node.role?.value;
    if (!role) continue;

    const focusable = propValue(node, "focusable") === true;
    if (!INTERACTIVE_ROLES.has(role) && !focusable) continue;

    const name = (node.name?.value ?? "").trim();
    const isValueRole = VALUE_ROLES.has(role);
    // Skip nameless non-input noise (e.g. a focusable wrapper with no label).
    if (!name && !isValueRole) continue;

    // backendDOMNodeId is required to act on the element later; without it the
    // element isn't actionable, so don't surface it.
    if (node.backendDOMNodeId === undefined) continue;

    const sensitive = propValue(node, "protected") === true;

    counter += 1;
    const ref = `e${counter}`;
    refToBackendId[ref] = node.backendDOMNodeId;

    const el: BrowserElement = { ref, role, name };
    if (sensitive) {
      el.sensitive = true; // value intentionally omitted
    } else if (isValueRole) {
      const v = (node.value?.value as string | undefined)?.toString();
      if (v) el.value = v;
    }
    elements.push(el);
  }

  return { elements, refToBackendId };
}

/** Default cap for extracted page text (chars) — keeps content within a sane
 *  token budget; the agent can scroll + re-read for more. */
export const CONTENT_CHAR_CAP = 12_000;

/** Cap for extracted links/images per call — keeps the result token-bounded;
 *  a busy page can have thousands of <a>/<img>. The agent narrows the page
 *  (navigate/scroll) and re-extracts for more. */
export const EXTRACT_LINK_CAP = 200;

/**
 * In-page JS (string) that collects deduped, absolute link + image URLs and
 * returns them as a JSON-serializable object. Run via CDP Runtime.evaluate with
 * returnByValue. Kept here (not in the renderer) so the extraction contract is
 * defined alongside its types and is unit-testable. `cap` bounds each list;
 * `truncated` is set when either hit the cap.
 *
 * - Links: <a href> with a real navigable href (skips javascript:/empty/#-only).
 * - Images: <img src> (skips empty/data: noise beyond a length sanity bound is
 *   left to the page; data URLs are dropped — they're inline, not fetchable URLs).
 * - URLs are absolute (the DOM's .href/.src already resolve against the base).
 */
export function buildExtractLinksScript(cap = EXTRACT_LINK_CAP): string {
  return `(function(){
    var cap=${cap};
    var links=[],images=[],lt=false,it=false,seenL={},seenI={};
    var as=document.querySelectorAll('a[href]');
    for(var i=0;i<as.length;i++){
      var a=as[i],u=a.href;
      if(!u||u.indexOf('javascript:')===0||u==='#'||u.charAt(u.length-1)==='#'&&u.indexOf('#')===u.length-1)continue;
      if(seenL[u])continue;seenL[u]=1;
      if(links.length>=cap){lt=true;break;}
      links.push({text:(a.textContent||'').trim().slice(0,200),url:u});
    }
    var ims=document.querySelectorAll('img[src]');
    for(var j=0;j<ims.length;j++){
      var im=ims[j],s=im.src;
      if(!s||s.indexOf('data:')===0)continue;
      if(seenI[s])continue;seenI[s]=1;
      if(images.length>=cap){it=true;break;}
      var o={url:s};var alt=(im.getAttribute('alt')||'').trim();if(alt)o.alt=alt.slice(0,200);
      images.push(o);
    }
    return {links:links,images:images,truncated:lt||it};
  })()`;
}

/**
 * Pure: normalize raw extracted page text — collapse runs of whitespace/blank
 * lines, trim, and cap to `cap` chars (marking truncation). The renderer pulls
 * raw innerText via CDP; this keeps the cleanup logic testable and consistent.
 */
export function cleanPageText(
  raw: string,
  cap: number = CONTENT_CHAR_CAP,
): { text: string; truncated: boolean } {
  const normalized = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= cap) return { text: normalized, truncated: false };
  return { text: normalized.slice(0, cap) + "\n…(truncated)", truncated: true };
}

/** Render a snapshot's element list as the compact text block shown to the LLM. */
export function renderElementList(elements: BrowserElement[]): string {
  if (elements.length === 0) return "(no interactive elements found)";
  return elements
    .map((e) => {
      const namePart = e.name ? ` "${e.name}"` : "";
      const valuePart =
        e.sensitive || e.requiresHumanInput
          ? " [sensitive]"
          : e.value
            ? ` =${JSON.stringify(e.value)}`
            : "";
      const manual = e.requiresHumanInput ? " [human input required]" : "";
      return `[ref=${e.ref}] ${e.role}${namePart}${valuePart}${manual}`;
    })
    .join("\n");
}
