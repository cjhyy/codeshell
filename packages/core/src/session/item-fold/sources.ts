/**
 * The web pages a turn used, as one list without repeats. Tools report them as
 * data beside their text; nothing here reads a page or a reply for links.
 */
import type { WebSource } from "../../types.js";
import { sessionItemLimits } from "./limits.js";
import { utf8Length } from "./utf8.js";

/** Query parameters that grant whoever holds the link access to the page. */
const SECRET_PARAMETERS = new Set([
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "auth_token",
  "awsaccesskeyid",
  "client_secret",
  "id_token",
  "jwt",
  "key-pair-id",
  "password",
  "policy",
  "refresh_token",
  "sig",
  "sign",
  "signature",
  "token",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-signature",
  "x-goog-credential",
  "x-goog-signature",
  "x-oss-signature",
]);

/** Page titles are somebody else's text: nothing in one may move a terminal or reorder a line. */
const UNSHOWN = /[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu;

/** Names that only resolve inside somebody's own network. */
const LOCAL_SUFFIXES = [
  ".arpa",
  ".corp",
  ".home",
  ".internal",
  ".intranet",
  ".invalid",
  ".lan",
  ".local",
  ".localdomain",
  ".localhost",
  ".private",
  ".test",
];

function publicHost(host: string): boolean {
  // Of IPv6, only 2000::/3 is routed on the internet.
  if (host.startsWith("[")) return /^\[[23][0-9a-f]{3}:/.test(host);
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  // `URL` has already written every numeric form as four decimal parts.
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(name);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return name.includes(".") && !LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** The address as the list keeps it, or nothing when it must not be listed. */
function sourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > sessionItemLimits.sourceUrl) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (url.username || url.password || !publicHost(url.hostname)) return;
  for (const name of url.searchParams.keys()) if (SECRET_PARAMETERS.has(name.toLowerCase())) return;
  url.hash = "";
  return url.href.length <= sessionItemLimits.sourceUrl ? url.href : undefined;
}

function cleaned(source: WebSource): WebSource | undefined {
  const url = sourceUrl(source.url);
  if (!url) return;
  const words = typeof source.title === "string" ? source.title.replace(UNSHOWN, " ").trim() : "";
  const title = [...words].slice(0, sessionItemLimits.sourceTitle).join("");
  const from = [...new Set((source.from ?? []).map(sourceUrl))].filter(
    (alias): alias is string => !!alias && alias !== url,
  );
  return {
    url,
    ...(title && { title }),
    ...(from.length && { from: from.slice(0, sessionItemLimits.sourceRedirects) }),
  };
}

/** One entry for both when they are the same page, in the place of `a`. */
function joined(a: WebSource, b: WebSource): WebSource | undefined {
  const moved = !!b.from?.includes(a.url);
  if (a.url !== b.url && !moved && !a.from?.includes(b.url)) return;
  const url = moved ? b.url : a.url;
  const title = a.title ?? b.title;
  const from = [...new Set([...(a.from ?? []), ...(b.from ?? []), a.url, b.url])]
    .filter((alias) => alias !== url)
    .slice(0, sessionItemLimits.sourceRedirects);
  return { url, ...(title && { title }), ...(from.length && { from }) };
}

/**
 * `held` with `added` behind it, in order of first appearance. A page is its
 * address without the fragment, or after a redirect the final one. Adding the
 * same pages again changes nothing, so events may be applied twice.
 */
export function mergeSources(
  held: readonly WebSource[] | undefined,
  added: readonly WebSource[],
): WebSource[] {
  const list = [...(held ?? [])];
  let bytes = utf8Length(JSON.stringify(list));
  for (const raw of added) {
    let source = cleaned(raw);
    if (!source) continue;
    let at = -1;
    for (let i = 0; i < list.length; i++) {
      const both: WebSource | undefined = joined(list[i]!, source);
      if (!both) continue;
      source = both;
      // Two entries turned out to be one page: the earlier place keeps it.
      if (at < 0) at = i;
      else list.splice(i--, 1);
    }
    if (at >= 0) {
      list[at] = source;
      bytes = utf8Length(JSON.stringify(list));
      continue;
    }
    const cost = utf8Length(JSON.stringify(source)) + 1;
    if (list.length >= sessionItemLimits.turnSources) continue;
    if (bytes + cost > sessionItemLimits.turnSourceBytes) continue;
    list.push(source);
    bytes += cost;
  }
  return list;
}
