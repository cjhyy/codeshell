import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

export interface RecentComputer {
  origin: string;
  name: string;
  environmentId?: string;
}

export interface CurrentComputer extends RecentComputer {
  relay: boolean;
  status: RemoteApp["status"];
}

export type Reachability = "reachable" | "protected" | "unreachable" | "unknown";
export const addressStatus = {
  reachable: "addressReachable",
  protected: "addressProtected",
  unreachable: "addressOffline",
  unknown: "addressUnknown",
  checking: "addressChecking",
} as const;

function friendlyName(item: RecentComputer) {
  return item.name && item.name !== new URL(item.origin).host ? item.name : undefined;
}

export function computerName(item: RecentComputer) {
  return friendlyName(item) || new URL(item.origin).hostname;
}

/** Only the display is grouped. Each connection still uses its exact saved origin and credentials. */
export function directComputerList(
  recent: RecentComputer[],
  checks: Readonly<Record<string, Reachability>>,
  current?: CurrentComputer,
) {
  const saved =
    current && !current.relay ? recent.find((item) => item.origin === current.origin) : undefined;
  const sameIdentity =
    !current?.environmentId ||
    !saved?.environmentId ||
    current.environmentId === saved.environmentId;
  const selected = current && {
    ...current,
    name:
      friendlyName(current) ||
      (sameIdentity && saved && friendlyName(saved)) ||
      (current.environmentId &&
        recent.find((item) => item.environmentId === current.environmentId && friendlyName(item))
          ?.name) ||
      current.name,
    environmentId: current.environmentId ?? saved?.environmentId,
  };
  const entries = recent.filter((item) => current?.relay || item.origin !== current?.origin);
  // Older versions kept only the advertised name and address. Use both for display and
  // don't fold two known, distinct Host identities into one when names collide.
  const legacyKey = (item: RecentComputer) =>
    friendlyName(item) ? JSON.stringify([new URL(item.origin).hostname, item.name]) : item.origin;
  const identities = new Map<string, Set<string>>();
  for (const item of selected && !selected.relay ? [selected, ...entries] : entries) {
    if (!item.environmentId) continue;
    const key = legacyKey(item);
    const ids = identities.get(key) ?? new Set();
    ids.add(item.environmentId);
    identities.set(key, ids);
  }
  const groupKey = (item: RecentComputer) => {
    const key = legacyKey(item);
    const ids = identities.get(key);
    return item.environmentId ?? (ids?.size === 1 ? [...ids][0] : "legacy:" + key);
  };
  const visible: RecentComputer[] = [];
  const seen = new Set<string>();
  if (selected?.status === "online" && !selected.relay) seen.add(groupKey(selected));
  // Prefer an accessible address over a login challenge, then preserve recency.
  for (const status of ["reachable", "protected"] as const) {
    for (const item of entries) {
      if (checks[item.origin] !== status || seen.has(groupKey(item))) continue;
      seen.add(groupKey(item));
      visible.push(item);
    }
  }
  const others = entries.filter((item) => !visible.includes(item));
  return { current: selected, visible, others };
}
