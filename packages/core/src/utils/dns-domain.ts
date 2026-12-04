import { getDomain } from "tldts";

/** A registrable DNS domain, excluding public and private suffixes. */
export function normalizeDnsDomain(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const value = raw.toLowerCase();
  if (
    value.length > 253 ||
    !value.includes(".") ||
    !value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    !getDomain(value, { allowPrivateDomains: true })
  )
    return;
  return value;
}
