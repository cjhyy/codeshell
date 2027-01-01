/**
 * Markdown body renderer.
 *
 * Used for completed assistant messages. While a message is still
 * streaming we render plain text to avoid jitter from re-parsing
 * half-formed markdown on every token.
 *
 * Plugins:
 *   - remark-gfm: tables, strikethrough, task lists, autolinks.
 *   - rehype-highlight: server-side code highlighting via highlight.js.
 *
 * highlight.js' GitHub CSS is bundled at module level — small
 * (~3KB) and gives us a sensible default theme that reads on a light
 * background.
 */

import { PagedText, needsPagedMarkdown } from "./components/PagedText";
import React, { memo, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github.css";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

/**
 * Explicit language set instead of rehype-highlight's default bundle.
 *
 * The default pulls in ~37 grammars and, with `detect: true`, runs
 * auto-detection against all of them for every unlabelled code block — both a
 * first-load size cost and per-render work. These cover what actually shows up
 * in this app's transcripts; anything else renders as plain text, which is a far
 * better trade than shipping every grammar to every user.
 *
 * `typescript` also covers JS/TSX/JSX, `xml` covers HTML.
 */
const HIGHLIGHT_LANGUAGES = {
  bash,
  css,
  diff,
  go,
  json,
  markdown,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
};

type SanitizeAttribute = NonNullable<SanitizeSchema["attributes"]>[string][number];

function stripClassNameAttributes(
  attributes: SanitizeSchema["attributes"],
): NonNullable<SanitizeSchema["attributes"]> {
  return Object.fromEntries(
    Object.entries(attributes ?? {}).map(([tag, attrs]) => [
      tag,
      attrs.filter(
        (attr) => !(attr === "className" || (Array.isArray(attr) && attr[0] === "className")),
      ),
    ]),
  ) as NonNullable<SanitizeSchema["attributes"]>;
}

const SANITIZE_ATTRIBUTES = stripClassNameAttributes(defaultSchema.attributes);
const HIGHLIGHT_CODE_CLASS_NAMES: SanitizeAttribute = ["className", "hljs", /^language-[\w-]+$/];
const HIGHLIGHT_SPAN_CLASS_NAMES: SanitizeAttribute = ["className", /^hljs-[\w-]+$/];

type HastNode = {
  type?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

function rehypeDropEmptyClassNames() {
  return (tree: HastNode) => {
    dropEmptyClassNames(tree);
  };
}

function dropEmptyClassNames(node: HastNode): void {
  if (node.type === "element" && node.properties) {
    const className = node.properties.className;
    if (className === "" || (Array.isArray(className) && className.length === 0)) {
      delete node.properties.className;
    }
  }
  for (const child of node.children ?? []) dropEmptyClassNames(child);
}

/**
 * Sanitize schema for the raw HTML that rehype-raw now lets through. This is a
 * SECURITY boundary: the same <Markdown> renders untrusted assistant/LLM output
 * (and content the agent relayed from fetched web pages), so raw HTML must be
 * scrubbed of <script>, event handlers (onerror/onclick), <iframe>, etc. We
 * start from rehype's safe default and only widen it for the benign formatting
 * a README uses: <img> with width/height/align, and center alignment on
 * p/div/span. highlight.js uses class names, not inline style, but arbitrary
 * raw-HTML class names can trigger Tailwind utility classes (hidden/fixed/etc.).
 * Strip className from the default schema and add back only the code/span class
 * shapes needed by highlight.js. rehype-highlight runs after sanitization, so
 * syntax highlighting generated from markdown code fences still survives.
 */
const SANITIZE_SCHEMA = {
  ...defaultSchema,
  // Allow our internal path-link scheme (remarkPathLinks rewrites file paths to
  // `codeshell-path:` hrefs/srcs). Without this, sanitize drops the scheme and
  // every in-answer file/image link goes dead. http(s)/data/etc. stay from the
  // default whitelist; everything else is still scrubbed.
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "codeshell-path"],
    src: [...(defaultSchema.protocols?.src ?? []), "codeshell-path"],
  },
  attributes: {
    ...SANITIZE_ATTRIBUTES,
    img: [...(SANITIZE_ATTRIBUTES.img ?? []), "width", "height", "align"],
    p: [...(SANITIZE_ATTRIBUTES.p ?? []), "align"],
    div: [...(SANITIZE_ATTRIBUTES.div ?? []), "align"],
    span: [...(SANITIZE_ATTRIBUTES.span ?? []), HIGHLIGHT_SPAN_CLASS_NAMES],
    code: [...(SANITIZE_ATTRIBUTES.code ?? []), HIGHLIGHT_CODE_CLASS_NAMES],
  },
} satisfies SanitizeSchema;
import { Copy } from "./ui/icons";
import {
  remarkPathLinks,
  decodePathHref,
  decodeLocalPathHref,
  CODESHELL_PATH_SCHEME,
  isDomainShapedFirstSegment,
} from "./markdown/remarkPathLinks";
import { classifyPath } from "./tool-cards/attachments";
import { Lightbox } from "./chat/Lightbox";
import { useCopyFeedback } from "./ui/useCopyFeedback";
import { openFileTarget } from "./chat/openWith";
import { useToast } from "./ui/ToastProvider";
import { useT } from "./i18n/I18nProvider";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { SessionUiAuthority } from "./sessionUiAuthority";
import { classifyMediaPath } from "../shared/media-preview";
import { InlineMedia } from "./chat/InlineMedia";
import { useLocalRuntimeActions } from "./runtime/RuntimeCapabilities";
import {
  ChatFilePaths,
  useCandidates,
  useChatFilePaths,
  useMention,
} from "./markdown/chatFilePaths";
import { nativeBasename } from "./nativePath";

export type MarkdownRootStatus = SessionUiAuthority["rootStatus"];

interface Props {
  filePaths?: ChatFilePaths | null;
  text: string;
  /** Opaque Session authority used for file-existence checks. */
  sessionId?: string | null;
  /** Current Main-resolved Session root identity. */
  sessionMainRootId?: string | null;
  /** Current Session root health; relative paths fail closed unless it is ok. */
  rootStatus?: MarkdownRootStatus;
  /**
   * Workspace dir for the session this message belongs to. Used to resolve
   * relative image paths (e.g. `docs/x.png`) to an absolute `file://` URL so
   * the inline thumbnail can load. Omitted in contexts with no workspace
   * (skill/agent bodies) — relative image paths there degrade to a link.
   */
  cwd?: string | null;
  /**
   * A whole document (file preview) rather than a chat message: render it
   * completely, and let the browser skip layout for off-screen tables and
   * code blocks instead of paging the source.
   */
  document?: boolean;
}

/** Off-screen tables and code blocks skip layout and paint (Codex parity). */
const documentBodyClassName =
  "[&_[data-md-block]]:[content-visibility:auto] " +
  "[&_[data-md-block]]:[contain-intrinsic-size:auto_240px]";

export const markdownBodyClassName =
  "min-w-0 max-w-[720px] text-[length:var(--cs-prose-size,0.875rem)] leading-[var(--cs-prose-line,1.625)] text-foreground [overflow-wrap:anywhere] " +
  "[&_p]:my-2 [&_h1]:mb-2 [&_h1]:mt-3 [&_h1]:text-xl [&_h1]:font-semibold " +
  "[&_h2]:mb-2 [&_h2]:mt-3 [&_h2]:text-lg [&_h2]:font-semibold " +
  "[&_h3]:mb-1.5 [&_h3]:mt-2.5 [&_h3]:text-base [&_h3]:font-semibold " +
  "[&_h4]:mb-1 [&_h4]:mt-2 [&_h4]:font-semibold [&_ul]:my-2 [&_ol]:my-2 " +
  // Tailwind v4 preflight resets ul/ol to `list-style: none`; restore the
  // bullet/number markers so standard markdown lists show prefixes. list-outside
  // keeps the marker within the pl-6 indent.
  "[&_ul]:list-disc [&_ol]:list-decimal [&_ul]:list-outside [&_ol]:list-outside " +
  "[&_ul]:pl-6 [&_ol]:pl-6 [&_li]:my-1 [&_blockquote]:my-2 " +
  "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 " +
  "[&_blockquote]:text-muted-foreground [&_a]:text-primary [&_a]:underline-offset-2 " +
  "[&_a:hover]:underline [&_code:not(pre_code)]:rounded-sm [&_code:not(pre_code)]:bg-muted " +
  "[&_code:not(pre_code)]:px-1.5 [&_code:not(pre_code)]:py-0.5 " +
  "[&_code:not(pre_code)]:font-mono [&_code:not(pre_code)]:text-[0.92em] " +
  "[&_table]:border-collapse [&_table]:text-xs " +
  "[&_th]:border [&_td]:border [&_th]:border-border [&_td]:border-border " +
  "[&_th]:bg-muted [&_th]:px-2 [&_th]:py-1 [&_td]:px-2 [&_td]:py-1";

type MarkdownTableProps = React.ComponentPropsWithoutRef<"table"> & { node?: unknown };

export function MarkdownTable({ node: _node, className, ...props }: MarkdownTableProps) {
  const { t } = useT();
  return (
    <div
      className="my-3 min-w-0 max-w-full overflow-x-auto rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
      tabIndex={0}
      data-md-block
      role="region"
      aria-label={t("msg.markdown.table")}
    >
      <table
        className={cn(
          "w-max min-w-full border-collapse text-[length:var(--cs-table-size,0.75rem)] leading-[var(--cs-table-line,1.5)]",
          className,
        )}
        {...props}
      />
    </div>
  );
}

export const streamingMarkdownClassName = cn(
  markdownBodyClassName,
  "text-muted-foreground [&_pre]:m-0 [&_pre]:whitespace-pre-wrap [&_pre]:border-0 [&_pre]:bg-transparent [&_pre]:p-0 [&_pre]:font-sans",
);

/** Session scope the link and image components resolve paths against. */
interface MarkdownLinkScope {
  filePaths?: ChatFilePaths | null;
  document?: boolean;
  cwd?: string | null;
  sessionId?: string | null;
  sessionMainRootId?: string | null;
  rootStatus?: MarkdownRootStatus;
}
const MarkdownLinkScopeContext = React.createContext<MarkdownLinkScope>({});

const REMARK_PLUGINS = [remarkGfm, remarkPathLinks];
// rehype-raw parses raw HTML embedded in markdown (e.g. a README's
// `<p align="center"><img …></p>`) into real hast nodes so our `img`/`a`
// component overrides apply to them too. rehype-sanitize IMMEDIATELY
// after scrubs that HTML (script/iframe/event-handlers) — required
// because this same renderer shows untrusted assistant/LLM output.
// Order: raw → sanitize → highlight (highlight adds hljs spans last, so
// sanitize must precede it or it'd strip the highlight classNames).
const REHYPE_PLUGINS: React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"] = [
  rehypeRaw,
  [rehypeSanitize, SANITIZE_SCHEMA],
  rehypeDropEmptyClassNames,
  // detect:false — auto-detection only pays off with the full grammar
  // bundle; with an explicit set an unlabelled block is better left as
  // plain text than guessed from a partial language list.
  [rehypeHighlight, { detect: false, ignoreMissing: true, languages: HIGHLIGHT_LANGUAGES }],
];

function markdownUrlTransform(url: string): string {
  return url.startsWith(CODESHELL_PATH_SCHEME) ? url : defaultUrlTransform(url);
}

type MarkdownImageProps = React.ComponentPropsWithoutRef<"img"> & { node?: unknown };
function MarkdownImage({ src, alt, node: _node, ...rest }: MarkdownImageProps) {
  const { cwd, sessionId, sessionMainRootId, rootStatus } =
    React.useContext(MarkdownLinkScopeContext);
  const localActions = useLocalRuntimeActions();
  // Remote media stays an explicit link, including image-style media
  // embeds. Never try to decode a remote MP3/MP4 as an image.
  if (src && isRemoteMediaSource(src)) {
    return (
      <a href={src} onClick={(event) => openRemoteMarkdownLink(event, src)}>
        {alt || src}
      </a>
    );
  }
  const localDecoded = src ? (decodePathHref(src) ?? decodeLocalPathHref(src)) : null;
  if (!localActions && src && (localDecoded || !/^(data:|https?:|blob:)/i.test(src))) {
    return (
      <span title={localDecoded?.path ?? src}>{alt || basename(localDecoded?.path ?? src)}</span>
    );
  }
  // Accept Codex-style ![label](path.mp3) as well as ordinary links.
  // Bare filenames in image syntax are relative file references too.
  const mediaPath = localDecoded?.path ?? (src ? decodeLocalMediaPath(src) : null);
  const mediaKind = mediaPath ? classifyMediaPath(mediaPath) : null;
  if (mediaPath && mediaKind) {
    return (
      <InlineMedia
        path={mediaPath}
        kind={mediaKind}
        cwd={cwd}
        sessionId={sessionId}
        sessionMainRootId={sessionMainRootId}
        rootStatus={rootStatus}
        label={alt}
      />
    );
  }
  if (localDecoded && classifyPath(localDecoded.path) === "image") {
    return (
      <InlineImageLink
        path={localDecoded.path}
        cwd={cwd}
        sessionId={sessionId}
        rootStatus={rootStatus}
        alt={alt}
      />
    );
  }
  // A plain local/relative image src (e.g. a README's
  // `<img src="docs/images/x.png">` or markdown `![](docs/x.png)`)
  // can't load via file:// (webSecurity + CSP `img-src 'self' data:`).
  // Route it through InlineImageLink, which resolves it against cwd
  // and loads the bytes as a data: URL. data:/http(s)/blob srcs are
  // already loadable, so leave those as a plain <img>.
  if (src && !/^(data:|https?:|blob:)/i.test(src)) {
    return (
      <InlineImageLink
        path={src}
        cwd={cwd}
        sessionId={sessionId}
        rootStatus={rootStatus}
        alt={alt}
      />
    );
  }
  return <img src={src} alt={alt} {...rest} />;
}

type MarkdownLinkProps = React.ComponentPropsWithoutRef<"a"> & { node?: unknown };
function MarkdownLink({ href, children, node: _node, ...rest }: MarkdownLinkProps) {
  const { cwd, sessionId, sessionMainRootId, rootStatus, filePaths, document } =
    React.useContext(MarkdownLinkScopeContext);
  const localActions = useLocalRuntimeActions();
  const schemeDecoded = href ? decodePathHref(href) : null;
  const localDecoded = href ? decodeLocalPathHref(href) : null;
  const mediaFilename = href ? decodeLocalMediaPath(href) : null;
  const decoded = schemeDecoded ?? localDecoded ?? (mediaFilename ? { path: mediaFilename } : null);
  const isPathLink = decoded !== null;
  useMention(localActions ? (filePaths ?? null) : null, decoded?.path);
  if (decoded && !localActions) return <span title={decoded.path}>{children}</span>;
  const mediaKind = decoded ? classifyMediaPath(decoded.path) : null;
  if (decoded && mediaKind && !decoded.line) {
    const caption = extractText(children);
    return (
      <InlineMedia
        path={decoded.path}
        kind={mediaKind}
        cwd={cwd}
        sessionId={sessionId}
        sessionMainRootId={sessionMainRootId}
        rootStatus={rootStatus}
        label={caption === decoded.path ? undefined : caption}
      />
    );
  }
  // Inline-render image/SVG artifacts (GenerateImage output,
  // Playwright screenshots, generated SVGs) as a thumbnail right
  // in the answer, so the user sees the picture instead of an
  // unclickable path. Click opens a full-screen Lightbox; the
  // filename caption still opens the file in the OS app.
  if (schemeDecoded && classifyPath(schemeDecoded.path) === "image") {
    return (
      <InlineImageLink
        path={schemeDecoded.path}
        cwd={cwd}
        sessionId={sessionId}
        rootStatus={rootStatus}
      />
    );
  }
  if (localDecoded && classifyPath(localDecoded.path) === "image") {
    return (
      <InlineImageLink
        path={localDecoded.path}
        cwd={cwd}
        sessionId={sessionId}
        rootStatus={rootStatus}
      />
    );
  }
  // A path reference: render it as a file link ONLY if the file
  // actually exists (checked async in PathLink).
  // Missing files fall back to plain text, so a path the model
  // invented — or `obj.method` shaped like a path — never becomes a
  // dead link. The link shows just the filename; hover reveals the
  // full path.
  if (
    !document &&
    schemeDecoded &&
    !schemeDecoded.path.includes("/") &&
    !schemeDecoded.path.includes("\\")
  ) {
    return (
      <FilenameLink paths={filePaths ?? null} name={schemeDecoded.path} line={schemeDecoded.line}>
        {children}
      </FilenameLink>
    );
  }
  if (isPathLink && decoded) {
    return (
      <PathLink
        path={decoded.path}
        line={decoded.line}
        auto={schemeDecoded !== null}
        cwd={cwd}
        sessionId={sessionId}
        sessionMainRootId={sessionMainRootId}
        rootStatus={rootStatus}
      >
        {children}
      </PathLink>
    );
  }
  return (
    <a
      href={href}
      {...rest}
      onClick={(e) => {
        if (href) openRemoteMarkdownLink(e, href);
      }}
    >
      {children}
    </a>
  );
}

// Module-level so react-markdown sees the same component types on every
// render. Inline definitions made each re-render remount every link, image
// and code block, dropping their state and re-sending file checks.
const MARKDOWN_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>["components"] = {
  img: MarkdownImage,
  a: MarkdownLink,
  table: MarkdownTable,
  // Wrap multi-line code blocks with a header bar showing the language label
  // (when react-markdown supplies a `language-*` class) and a copy button.
  pre: ({ children, node: _node, ...rest }) => <CodeBlock {...rest}>{children}</CodeBlock>,
};

/**
 * Parses only when `text` changes. Session scope reaches links and images
 * through context, so a root-status or session change re-renders just those
 * instead of re-running remark/rehype-highlight over the whole message.
 */
const MarkdownSource = memo(function MarkdownSource({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      urlTransform={markdownUrlTransform}
      components={MARKDOWN_COMPONENTS}
    >
      {text}
    </ReactMarkdown>
  );
});

/**
 * Memoized — re-parses markdown only when `text` actually changes.
 * Without memo, every dispatch from a streaming text_delta would
 * re-run ReactMarkdown/remark-gfm/rehype-highlight on every completed
 * assistant message in the transcript, which is the dominant cost
 * in long sessions.
 */
function MarkdownImpl({
  filePaths,
  text,
  cwd,
  sessionId,
  sessionMainRootId,
  rootStatus,
  // Named apart from the global `document` inside this component.
  document: isDocument = false,
}: Props) {
  const standalone = useChatFilePaths(
    !filePaths && !isDocument && rootStatus === "ok" ? sessionId : null,
    sessionMainRootId,
    cwd,
  );
  const paths =
    filePaths &&
    filePaths.sessionId === sessionId &&
    filePaths.rootId === sessionMainRootId &&
    filePaths.cwd === cwd &&
    rootStatus === "ok" &&
    !isDocument
      ? filePaths
      : standalone;
  const scope = React.useMemo<MarkdownLinkScope>(
    () => ({
      cwd,
      sessionId,
      sessionMainRootId,
      rootStatus,
      filePaths: paths,
      document: isDocument,
    }),
    [cwd, sessionId, sessionMainRootId, rootStatus, paths, isDocument],
  );
  if (!isDocument && needsPagedMarkdown(text)) return <PagedText text={text} sourceNotice />;
  return (
    <div className={cn(markdownBodyClassName, isDocument && documentBodyClassName)}>
      <MarkdownLinkScopeContext.Provider value={scope}>
        <MarkdownSource text={text} />
      </MarkdownLinkScopeContext.Provider>
    </div>
  );
}

export const Markdown = memo(MarkdownImpl);

function isRemoteMediaSource(src: string): boolean {
  if (!/^https?:/i.test(src)) return false;
  try {
    return classifyMediaPath(new URL(src).pathname) !== null;
  } catch {
    return false;
  }
}

export function openRemoteMarkdownLink(
  event: React.MouseEvent<HTMLAnchorElement>,
  href: string,
): void {
  if (!/^https?:/i.test(href)) return;
  event.preventDefault();
  // Match all Markdown web links: the browser panel by default, external with
  // the platform modifier key.
  if (event.metaKey || event.ctrlKey) {
    void window.codeshell.openExternal(href);
  } else {
    window.dispatchEvent(new CustomEvent("codeshell:open-url", { detail: { url: href } }));
  }
}

/** Media references can also contain spaces or a bare filename. Remote URLs
 * retain ordinary link behavior and never become an automatic network player. */
function decodeLocalMediaPath(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value.split(/[?#]/, 1)[0] ?? "");
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(decoded) || !classifyMediaPath(decoded)) return null;
    if (decoded.includes("/") && isDomainShapedFirstSegment(decoded.split("/")[0]!)) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Last path segment — the filename we show as the link label. */
function basename(path: string): string {
  return nativeBasename(
    path,
    typeof window === "undefined" ? undefined : window.codeshell?.platform,
  );
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function joinPath(cwd: string, path: string): string {
  const sep = cwd.includes("\\") ? "\\" : "/";
  return `${cwd.replace(/[\\/]+$/, "")}${sep}${path.replace(/^\.\//, "")}`;
}

/** Resolve a (possibly relative) path against cwd into an absolute path for the
 *  hover tooltip. Absolute paths pass through; relative joins onto cwd. */
function toAbsolute(path: string, cwd?: string | null): string {
  if (isAbsolutePath(path)) return path;
  if (!cwd) return path;
  return joinPath(cwd, path);
}

// Existence-check cache: keyed by `${sessionId}\0${cwd}\0${path}`. A path can appear many
// times across a transcript; this keeps repeated answers from re-hitting the
// fs:exists IPC for the same file.
//
// Cache positives until files change or a preview discovers a missing path.
// Negative checks are repeated because the agent may still be creating the file.
const existsCache = new Map<string, boolean>();

async function checkExists(
  sessionId: string | null,
  sessionMainRootId: string | null,
  rootStatus: MarkdownRootStatus | undefined,
  cwd: string | null,
  path: string,
): Promise<boolean> {
  const root = cwd ?? "";
  const generation = filesChangedNonce;
  const key = `${sessionId ?? ""}\0${sessionMainRootId ?? ""}\0${rootStatus ?? ""}\0${root}\0${path}`;
  if (existsCache.get(key) === true) return true;
  const absolute = isAbsolutePath(path);
  if (!absolute && rootStatus !== "ok") return false;
  try {
    // Desktop can check an absolute file without a project. This checks only
    // metadata; external file contents are read after the user opens the link.
    // Web and older bridges retain their Session-scoped existence check.
    let ok: boolean;
    if (absolute && typeof window.codeshell.localFileExists === "function") {
      ok = await window.codeshell.localFileExists(path);
    } else {
      if (!sessionId || !sessionMainRootId) return false;
      ok = await window.codeshell.sessionFileExists(sessionId, sessionMainRootId, path);
    }
    if (ok && generation === filesChangedNonce) existsCache.set(key, true); // memoize positives only
    return ok;
  } catch {
    return false;
  }
}

// A bump source so PathLink re-checks existence after an AI turn writes files.
// files-changed fires at every turn end and carries no payload. It only needs
// to revive links whose earlier check raced a write (negatives are never
// cached), so it keeps the cached positives: otherwise every visible path link
// in the transcript would send its own fs:exists IPC after each turn.
// A preview that finds a file missing calls invalidateFileExistsCache, which
// drops the positives too.
let filesChangedNonce = 0;
const filesChangedListeners = new Set<() => void>();
export function recheckUnresolvedFileLinks(): void {
  filesChangedNonce++;
  for (const listener of filesChangedListeners) listener();
}
export function invalidateFileExistsCache(): void {
  existsCache.clear();
  recheckUnresolvedFileLinks();
}
if (typeof window !== "undefined") {
  window.addEventListener("codeshell:files-changed", recheckUnresolvedFileLinks);
}
function subscribeFilesChanged(cb: () => void): () => void {
  filesChangedListeners.add(cb);
  return () => filesChangedListeners.delete(cb);
}

/**
 * A file path mentioned in an answer. We confirm the file EXISTS before
 * making it clickable — a path the model invented, or a dotted token shaped
 * like a path (`obj.method`), resolves to nothing and
 * stays plain text. When it does exist the label is just the filename;
 * hovering shows the full (absolute) path. Click opens it in the Files panel;
 * ⌘/Ctrl-click escapes to the OS editor.
 */

function PathLink({
  auto,
  path,
  line,
  cwd,
  sessionId,
  sessionMainRootId,
  rootStatus,
  children,
}: {
  auto: boolean;
  path: string;
  line?: number;
  cwd?: string | null;
  sessionId?: string | null;
  sessionMainRootId?: string | null;
  rootStatus?: MarkdownRootStatus;
  children?: React.ReactNode;
}) {
  const localActions = useLocalRuntimeActions();
  // A positive result belongs only to this exact path and authority.
  const key = JSON.stringify([path, cwd, sessionId, sessionMainRootId, rootStatus]);
  const [confirmed, setConfirmed] = useState<string | null>(null);

  // Re-checks existence when an AI turn writes files (see filesChangedNonce):
  // a path to a just-created file whose FIRST check raced the write (→ false)
  // re-validates and becomes clickable without a session switch.
  const filesNonce = useSyncExternalStore(
    subscribeFilesChanged,
    () => filesChangedNonce,
    () => 0,
  );

  useEffect(() => {
    let cancelled = false;
    if (!localActions) {
      setConfirmed(null);
      return;
    }
    void checkExists(
      sessionId ?? null,
      sessionMainRootId ?? null,
      rootStatus,
      cwd ?? null,
      path,
    ).then((ok) => {
      if (!cancelled) setConfirmed(ok ? key : null);
    });
    return () => {
      cancelled = true;
    };
  }, [path, cwd, filesNonce, sessionId, sessionMainRootId, rootStatus, localActions, key]);

  // Not (yet) a known-existing file → render the original text, unstyled.
  if (!localActions || (!isAbsolutePath(path) && rootStatus !== "ok") || confirmed !== key) {
    return <span>{children}</span>;
  }

  return <ConfirmedLink path={path} cwd={cwd} line={line} auto={auto} />;
}

function FilenameLink({
  paths,
  name,
  line,
  children,
}: {
  paths: ChatFilePaths | null;
  name: string;
  line?: number;
  children: React.ReactNode;
}) {
  const candidates = useCandidates(paths, name);
  const nonce = useSyncExternalStore(
    subscribeFilesChanged,
    () => filesChangedNonce,
    () => 0,
  );
  const request = React.useMemo(
    () => ({ paths, candidates, nonce, line }),
    [paths, candidates, nonce, line],
  );
  const [match, setMatch] = useState<{ request: typeof request; path: string } | null>(null);
  const current = useRef<typeof request | null>(null);
  React.useLayoutEffect(() => {
    current.current = request;
    if (paths && candidates.length) {
      void paths.lookup(candidates, nonce).then((path) => {
        if (current.current === request) setMatch(path ? { request, path } : null);
      });
    }
    return () => {
      current.current = null;
    };
  }, [request, paths, candidates, nonce]);
  if (!paths || match?.request !== request) return <span>{children}</span>;
  return (
    <ConfirmedLink
      auto
      path={match.path}
      cwd={paths.cwd}
      line={line}
      verify={async () => {
        const path = await paths.unique(candidates);
        if (
          current.current !== request ||
          paths.candidates(name) !== candidates ||
          filesChangedNonce !== nonce
        )
          return false;
        if (path === match.path) return true;
        setMatch(null);
        return false;
      }}
    />
  );
}

function ConfirmedLink({
  path,
  cwd,
  line,
  verify,
  auto,
}: {
  auto: boolean;
  path: string;
  cwd?: string | null;
  line?: number;
  verify?: () => Promise<boolean>;
}) {
  const abs = toAbsolute(path, cwd);
  const tooltip = line ? `${abs}:${line}` : abs;
  const label = basename(path);

  return (
    <a
      href="#"
      data-path-link="true"
      className="inline-flex max-w-full items-baseline rounded-sm px-0.5 font-mono text-primary underline-offset-2 hover:bg-primary/10 hover:underline"
      title={tooltip}
      onClick={async (e) => {
        e.preventDefault();
        if (auto && !isAbsolutePath(abs)) return;
        if (verify && !(await verify())) return;
        openFileTarget(e, {
          path,
          cwd,
          line,
          absolutePath: auto && isAbsolutePath(abs) ? abs : undefined,
        });
      }}
    >
      <span className="truncate">{label}</span>
    </a>
  );
}

/**
 * Inline thumbnail for an image/SVG path mentioned in an assistant answer.
 * Loads the bytes via the images:readDataUrl IPC (returns a base64 data: URL)
 * because the renderer can't use `file://` — webSecurity blocks it and the CSP
 * only allows `img-src 'self' data:`. Clicking the thumbnail opens a
 * full-screen Lightbox; the filename caption opens the file in the internal
 * Files panel (⌘/Ctrl-click → OS default app), same as a normal path link.
 * Until the data URL resolves (and if it fails — relative path with no cwd,
 * deleted file, non-image), it shows a clickable filename link instead.
 */
function InlineImageLink({
  path,
  cwd,
  sessionId,
  rootStatus,
  alt,
}: {
  path: string;
  cwd?: string | null;
  sessionId?: string | null;
  rootStatus?: MarkdownRootStatus;
  alt?: string;
}) {
  const { t } = useT();
  const localActions = useLocalRuntimeActions();
  const [failed, setFailed] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const filename = basename(path);
  const imageLabel = alt?.trim() || filename;
  // Resolve to an absolute path, then load via the images:readDataUrl IPC.
  // We can't use `file://` directly — webSecurity blocks it and the CSP only
  // allows `img-src 'self' data:`. Main reads the bytes and returns a
  // base64 data: URL. Absolute paths used as-is; relative (docs/x.png) joined
  // onto the session workspace.
  const isAbs = isAbsolutePath(path);
  const relativeAuthorityUnavailable =
    !localActions || (!isAbs && Boolean(sessionId) && rootStatus !== "ok");
  const abs = relativeAuthorityUnavailable ? null : isAbs ? path : cwd ? joinPath(cwd, path) : null;
  // Tri-state: while the IPC is in flight we render nothing rather than the
  // fallback link, so a valid image doesn't flash "link → thumbnail" on every
  // mount. The link only shows once we know the image won't load (`failed`).
  const [loading, setLoading] = useState(Boolean(abs));

  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    setFailed(false);
    if (!abs) {
      setLoading(false);
      setFailed(true);
      return;
    }
    setLoading(true);
    void window.codeshell
      .readImageDataUrl(abs, { cwd: cwd ?? undefined })
      .then((dataUrl) => {
        if (cancelled) return;
        setLoading(false);
        if (dataUrl) setSrc(dataUrl);
        else setFailed(true);
      })
      .catch(() => {
        // Opening an external document grants only that file, so neighbouring
        // images can still be denied. Offer an explicit link without widening
        // the passive image read to the single-file preview API.
        if (cancelled) return;
        setLoading(false);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [abs, cwd]);

  if (relativeAuthorityUnavailable) return <span>{filename}</span>;

  if (loading) {
    return (
      <span className="my-2 inline-flex max-w-full flex-col gap-1 align-top">
        <Button
          type="button"
          variant="link"
          className="h-auto justify-start p-0 font-mono text-xs"
          title={path}
          onClick={(e) => openFileTarget(e, { path, cwd })}
        >
          {filename}
        </Button>
      </span>
    );
  }

  if (!src || failed) {
    // Couldn't resolve to an absolute path (relative with no cwd) or the image
    // failed to load — degrade to a clickable link that shows only the
    // filename, not the full path. Click opens the file via openPath (which
    // resolves the relative path against cwd on the main side).
    return (
      <a
        href="#"
        data-path-link="true"
        title={path}
        onClick={(e) => openFileTarget(e, { path, cwd })}
      >
        {filename}
      </a>
    );
  }

  return (
    <span className="my-2 inline-flex max-w-full flex-col gap-1 align-top">
      <button
        type="button"
        className="max-w-full cursor-zoom-in self-start rounded-lg outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        aria-label={t("chat.composer.imageClickToZoom", { name: imageLabel })}
        onClick={() => setZoomed(true)}
      >
        <img
          className="max-h-80 max-w-full rounded-lg border object-contain"
          src={src}
          alt={imageLabel}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      </button>
      <Button
        type="button"
        variant="link"
        className="h-auto justify-start p-0 font-mono text-xs"
        title={path}
        onClick={(e) => openFileTarget(e, { path, cwd })}
      >
        {filename}
      </Button>
      {zoomed && (
        <Lightbox
          src={src}
          alt={imageLabel}
          path={path}
          cwd={cwd}
          name={filename}
          onClose={() => setZoomed(false)}
        />
      )}
    </span>
  );
}

/** Long code blocks (> this many lines) collapse to a scrollable, capped box
 *  with an expand toggle so a 500-line paste doesn't dominate the transcript. */
const CODE_COLLAPSE_LINES = 24;

function CodeBlock({ children, ...rest }: React.HTMLAttributes<HTMLPreElement>) {
  const preRef = useRef<HTMLPreElement>(null);
  const codeId = useId();
  const { copied, copy } = useCopyFeedback();
  const [expanded, setExpanded] = useState(false);
  const toast = useToast();
  const { t } = useT();

  let lang = "";
  // Read the language off the inner <code> className.
  const child = React.Children.toArray(children)[0] as
    | React.ReactElement<{ className?: string }>
    | undefined;
  if (child?.props?.className) {
    const m = /language-([\w-]+)/.exec(child.props.className);
    if (m) lang = m[1];
  }

  // Line count drives the collapse affordance. Derived from the raw text so it
  // doesn't depend on layout/measurement (works in tests + on first paint).
  const codeText = typeof child?.props === "object" ? extractText(child) : "";
  const lineCount = codeText ? codeText.replace(/\n$/, "").split("\n").length : 0;
  const collapsible = lineCount > CODE_COLLAPSE_LINES;
  const collapsed = collapsible && !expanded;

  const onCopy = async (): Promise<void> => {
    const text = preRef.current?.textContent ?? "";
    const success = await copy(text);
    toast({
      message: t(success ? "msg.markdown.copyCode" : "msg.copyFailed"),
      variant: success ? "success" : "error",
    });
  };

  return (
    <div
      className="cs-code-block my-3 overflow-hidden rounded-xl border border-border/80 bg-muted/20"
      data-md-block
    >
      <div className="flex min-h-9 items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-1">
        {lang && (
          <span className="font-mono text-[11px] uppercase tracking-wide text-muted-foreground">
            {lang}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto h-6 gap-1 px-2 text-xs"
          onClick={onCopy}
          aria-label={t("msg.markdown.copyCodeAria")}
        >
          <Copy size={11} /> {copied ? t("msg.markdown.copied") : t("msg.markdown.copy")}
        </Button>
      </div>
      <pre
        ref={preRef}
        {...rest}
        id={codeId}
        tabIndex={0}
        className={cn(
          "overflow-x-auto p-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          collapsed && "max-h-96 overflow-y-auto",
        )}
      >
        {children}
      </pre>
      {collapsible && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 w-full rounded-none border-t text-xs text-muted-foreground"
          aria-expanded={expanded}
          aria-controls={codeId}
          onClick={() => setExpanded((v) => !v)}
        >
          {collapsed
            ? t("msg.markdown.expandAll", { count: lineCount })
            : t("msg.markdown.collapse")}
        </Button>
      )}
    </div>
  );
}

/** Recursively pull text out of react-markdown's code children for line counting. */
function extractText(node: React.ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (React.isValidElement(node)) {
    return extractText((node.props as { children?: React.ReactNode }).children);
  }
  return "";
}
