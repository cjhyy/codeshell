/** Domain allowlist and page write ownership for the built-in browser. */
export interface BrowserAutomationPolicy {
  /**
   * Allowed host patterns. Empty array → allow all (whitelist disabled, the
   * permissive default for a local user-present app). A pattern matches a host
   * exactly, or as a suffix when prefixed with "." (".example.com" matches
   * "a.example.com" and "example.com").
   */
  allowedDomains: string[];
}

export const DEFAULT_POLICY: BrowserAutomationPolicy = { allowedDomains: [] };
/** Internal fail-closed sentinel: a non-empty pattern list with no match. */
export const DENY_ALL_POLICY: BrowserAutomationPolicy = { allowedDomains: [""] };

/** True if `url`'s host is allowed by the policy. Empty whitelist → allow all. */
export function isDomainAllowed(url: string, policy: BrowserAutomationPolicy): boolean {
  const list = policy.allowedDomains;
  if (!list || list.length === 0) return true; // whitelist disabled
  let host: string;
  try {
    // Match the domain, not host-with-port. A whitelist entry for example.com
    // should apply equally to https://example.com:8443.
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false; // unparseable URL → not allowed under an active whitelist
  }
  return list.some((raw) => {
    const pat = raw.trim().toLowerCase();
    if (!pat) return false;
    if (pat.startsWith(".")) {
      const bare = pat.slice(1);
      return host === bare || host.endsWith(pat);
    }
    return host === pat;
  });
}

/** An address an agent may ask a tab to open: an ordinary web page or a blank one. */
export function isWebPageAddress(url: string): boolean {
  try {
    const { protocol, pathname } = new URL(url);
    return (
      protocol === "http:" ||
      protocol === "https:" ||
      (protocol === "about:" && pathname === "blank")
    );
  } catch {
    return false;
  }
}

/**
 * Whether an action can change the page or submit something, and therefore
 * needs exclusive write control over the tab.
 *
 * Reads stay lock-free: making a snapshot contend for a writer lock would make
 * ordinary observation fail whenever another Session happens to hold the tab.
 * Unknown actions count as writes so a newly added one cannot silently bypass
 * the gate by not being listed here.
 */
const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "snapshot",
  "readContent",
  "extractLinks",
  "fetchImages",
  "screenshot",
  "listTabs",
  "scroll",
  "waitForLoad",
  "hover",
  "inspect",
]);

export function isWriteAction(action: string): boolean {
  return !READ_ONLY_ACTIONS.has(action);
}
