import { normalizeDnsDomain } from "../utils/dns-domain.js";
import type { CookieLike } from "./cookie-jar.js";

/** Cookie domain attributes may start with a dot. */
export function normalizeCookieDomain(raw: unknown): string | undefined {
  return typeof raw === "string" ? normalizeDnsDomain(raw.replace(/^\./, "")) : undefined;
}

/**
 * Whether a saved cookie can be sent to a host, without changing its scope.
 * Electron's hostOnly flag is authoritative. Legacy jars without it retain
 * the leading-dot convention also used by formatNetscapeCookies.
 */
export function cookieAppliesToHost(
  cookie: Pick<CookieLike, "domain" | "hostOnly">,
  rawHost: string,
): boolean {
  const host = normalizeCookieDomain(rawHost);
  const cookieDomain = normalizeCookieDomain(cookie.domain);
  if (
    !host ||
    !cookieDomain ||
    (cookie.hostOnly !== undefined && typeof cookie.hostOnly !== "boolean")
  )
    return false;
  if (host === cookieDomain) return true;
  const subdomains =
    cookie.hostOnly === false ||
    (cookie.hostOnly !== true && cookie.domain?.startsWith(".") === true);
  return subdomains && host.endsWith(`.${cookieDomain}`);
}
