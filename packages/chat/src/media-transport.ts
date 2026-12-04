import { lookup, type LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, fetch as fetchWithDispatcher } from "undici";

const privateAddressError = () => new Error("附件下载地址不能指向本机或私有网络");
function publicAddress(address: string): boolean {
  if (!isIP(address) || address.includes("%")) return false;
  const ip = ipaddr.process(address);
  return (
    ip.range() === "unicast" && (ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20)
  );
}

// The connector uses this answer directly in net.connect, keeping the URL
// hostname for TLS/SNI and certificate verification. Every new socket checks
// all address families, even when the client requests only one.
export function mediaLookup(resolve = lookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, verbatim: true }, (error, answers: LookupAddress[]) => {
      if (error) return callback(error, []);
      if (!answers.length || answers.some((row) => !publicAddress(row.address)))
        return callback(privateAddressError(), []);
      const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
      const matching = family ? answers.filter((row) => row.family === family) : answers;
      if (!matching.length) return callback(new Error("附件下载没有可用网络地址"), []);
      if (options.all) callback(null, matching);
      else callback(null, matching[0].address, matching[0].family);
    });
  };
}
const publicAgent = new Agent({ connect: { lookup: mediaLookup() } });
export function fetchMediaHop(
  fetchFn: typeof fetch,
  url: URL,
  headers: Headers,
  signal: AbortSignal,
  privateOrigin?: string,
): Promise<Response> {
  const local = privateOrigin !== undefined && url.origin === privateOrigin;
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw Error("附件下载地址必须使用 HTTPS");
  if (url.username || url.password) throw Error("附件下载地址不能包含登录信息");
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  if (
    !local &&
    (host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      (isIP(host) && !publicAddress(host)))
  )
    throw privateAddressError();
  const outgoing: [string, string][] = [];
  headers.forEach((value, name) => outgoing.push([name, value]));
  const init = {
    method: "GET",
    headers: outgoing,
    signal,
    redirect: "manual" as const,
    ...(!local && { dispatcher: publicAgent }),
  };
  // Use the same dispatcher-aware HTTP client in Node and Bun. A caller's
  // injected transport receives the same options (offline adapters use it to
  // supply synthetic responses without opening sockets).
  if (fetchFn === globalThis.fetch)
    return fetchWithDispatcher(url, init) as unknown as Promise<Response>;
  return fetchFn(url.href, init);
}
