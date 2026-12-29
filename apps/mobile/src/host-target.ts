export interface HostTarget {
  origin: string;
  pairingToken?: string;
  gateway?: { hostId: string; environmentId: string; sessionId: string; deviceId: string };
  accountRelay?: { ticket?: string };
  relay?: { name: string; environmentId: string };
}

function allowsLocalHttp(host: string): boolean {
  if (host === "localhost" || host.endsWith(".local") || host === "[::1]") return true;
  if (/^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host)) return true;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  const [first, second] = host.split(".").map(Number);
  return (
    first === 10 ||
    first === 127 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 169 && second === 254)
  );
}

/** Accept the Host's pairing URL, its mobile entry, or its bare origin. */
export function parseHostInput(input: string): HostTarget | null {
  const text = input.trim();
  if (text.length > 2048 || !/^https?:\/\//i.test(text) || /[\\\s\u0000-\u001f\u007f]/u.test(text))
    return null;
  try {
    const url = new URL(text);
    if (
      url.username ||
      url.password ||
      (url.protocol === "http:" && !allowsLocalHttp(url.hostname))
    )
      return null;
    if (url.pathname === "/__relay/claim/native" && url.protocol === "https:" && !url.search) {
      const ticket = url.hash.slice(1);
      if (
        /^[A-Za-z0-9_-]{43}$/.test(ticket) &&
        text === `${url.origin}/__relay/claim/native#${ticket}`
      ) {
        return { origin: url.origin, accountRelay: { ticket } };
      }
    }
    if (text.includes("#") || !["/", "/mobile", "/mobile/"].includes(url.pathname)) return null;
    const params = Array.from(url.searchParams.entries());
    if (!params.length) return { origin: url.origin };
    const [name, token] = params[0];
    if (params.length !== 1 || name !== "pairing" || !/^[A-Za-z0-9_-]{43}$/.test(token))
      return null;
    return { origin: url.origin, pairingToken: token };
  } catch {
    return null;
  }
}

/** SecureStore accepts only letters, digits, dot, underscore and hyphen.
 * Escape delimiters too, so each canonical ASCII origin has a unique prefix. */
export function hostStorageKey(origin: string, key: string): string {
  const prefix = origin.replace(/[^a-z0-9]/gi, (ch) => "_" + ch.charCodeAt(0).toString(16) + "_");
  return `v2_${prefix}.${key}`;
}
