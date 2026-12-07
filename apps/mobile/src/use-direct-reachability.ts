import { fetch as nativeFetch } from "expo/fetch";
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";
import type { Reachability, RecentComputer } from "./direct-computer-list";

async function probe(origin: string, signal: AbortSignal): Promise<Reachability> {
  try {
    const response = await nativeFetch(origin + "/health", {
      credentials: "omit",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal,
    });
    if (response.status === 401 || response.status === 403) return "protected";
    if (response.status >= 500) return "unreachable";
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))
      return "unknown";
    return (await response.json())?.ok === true ? "reachable" : "unknown";
  } catch {
    // Browsers may hide a reachable cross-origin response behind CORS or mixed-content rules.
    return Platform.OS === "web" && globalThis.location?.origin !== origin
      ? "unknown"
      : "unreachable";
  }
}

export function useDirectReachability(recent: RecentComputer[], currentOrigin?: string) {
  const [checks, setChecks] = useState<Record<string, Reachability>>({});
  const [revision, setRevision] = useState(0);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const addresses = recent.filter((item) => item.origin !== currentOrigin);
    if (!addresses.length) {
      setChecking(false);
      return;
    }
    let round: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      round?.abort();
      round = undefined;
      clearTimeout(timer);
    };
    const refresh = () => {
      stop();
      if (AppState.currentState === "background" || AppState.currentState === "inactive") return;
      const controller = new AbortController();
      round = controller;
      setChecking(true);
      timer = setTimeout(() => controller.abort(), 3500);
      void Promise.all(
        addresses.map(async ({ origin }) => {
          const status = await probe(origin, controller.signal);
          if (round === controller) setChecks((previous) => ({ ...previous, [origin]: status }));
        }),
      ).then(() => {
        if (round === controller) {
          clearTimeout(timer);
          setChecking(false);
        }
      });
    };
    refresh();
    const poll = setInterval(refresh, 30_000);
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
      else stop();
    });
    return () => {
      stop();
      clearInterval(poll);
      listener.remove();
    };
  }, [recent, currentOrigin, revision]);
  return { checks, checking, refresh: () => setRevision((value) => value + 1) };
}
