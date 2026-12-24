import { useCallback, useEffect, useRef, useState } from "react";
import type { RendererConfigurationTarget } from "../../preload/types";

export interface SessionWorkspaceProfile {
  name: string;
  label: string;
  description?: string;
  active?: boolean;
  /** Locally approved execution preference (imported hints never appear here). */
  runtime?: import("@cjhyy/code-shell-core/browser/session").ProfileRuntimePreference;
}

/**
 * What a first-run route may conclude from the identity list. Only `ready`
 * proves "no preference"; `loading` and `failed` never stand in for an empty
 * list. `unavailable` means this view has no local configuration to read (a
 * cloud project, an unavailable directory, an older bridge): no profile applies.
 */
export type SessionProfileRouting =
  | { status: "loading" }
  | { status: "failed"; message?: string }
  /** `everywhere`: the host cannot list profiles at all, for any conversation. */
  | { status: "unavailable"; everywhere?: true }
  | { status: "ready"; profiles: SessionWorkspaceProfile[] };

export interface SessionWorkspaceProfiles {
  /** Display list: the last loaded list for this target, empty after a failure. */
  profiles: SessionWorkspaceProfile[];
  /** The current request's outcome for this exact target and refresh. */
  routing: SessionProfileRouting;
  /** Read the list again (after a failure, or on an explicit user request). */
  retry: () => void;
}

interface Options {
  configurationAvailable: boolean;
  /**
   * The configuration target is still being resolved (session details or
   * workspace authority in flight). It settles to available or unavailable.
   */
  configurationPending?: boolean;
  configurationTarget: RendererConfigurationTarget;
  /**
   * Identity of what the target resolves to (target plus its root). An equal
   * key is the same list even if the target object was rebuilt; a different
   * key (another Session, a moved root) must be read again. Defaults to the
   * target's content.
   */
  configurationKey?: string;
  refreshKey: string;
}

interface Loaded {
  key: string;
  refreshKey: string;
  attempt: number;
  profiles: SessionWorkspaceProfile[] | null;
  error?: string;
}

const LOADING: SessionProfileRouting = { status: "loading" };
const UNAVAILABLE: SessionProfileRouting = { status: "unavailable" };
const NO_BRIDGE: SessionProfileRouting = { status: "unavailable", everywhere: true };

/** Load identity choices for the current configuration target and visible page. */
export function useSessionWorkspaceProfiles({
  configurationAvailable,
  configurationPending = false,
  configurationTarget,
  configurationKey = JSON.stringify(configurationTarget),
  refreshKey,
}: Options): SessionWorkspaceProfiles {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const targetRef = useRef(configurationTarget);
  targetRef.current = configurationTarget;
  const [attempt, setAttempt] = useState(0);
  const bridgeAvailable =
    typeof window !== "undefined" && typeof window.codeshell?.listProfiles === "function";

  useEffect(() => {
    let cancelled = false;
    if (!configurationAvailable) {
      setLoaded(null);
      return;
    }
    const listProfiles = window.codeshell.listProfiles;
    if (typeof listProfiles !== "function") {
      setLoaded(null);
      return;
    }
    const request = { key: configurationKey, refreshKey, attempt };
    void listProfiles(targetRef.current)
      .then((entries) => {
        if (cancelled) return;
        setLoaded({
          ...request,
          profiles: entries.map((profile) => ({
            name: profile.name,
            label: profile.label,
            description: profile.description,
            ...(profile.active ? { active: true } : {}),
            ...(profile.runtime ? { runtime: profile.runtime } : {}),
          })),
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoaded({
          ...request,
          profiles: null,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, configurationAvailable, configurationKey, refreshKey]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  const sameTarget = configurationAvailable && bridgeAvailable && loaded?.key === configurationKey;
  const profiles = sameTarget && loaded?.profiles ? loaded.profiles : EMPTY_PROFILES;
  let routing: SessionProfileRouting;
  if (!bridgeAvailable) routing = NO_BRIDGE;
  else if (!configurationAvailable) routing = configurationPending ? LOADING : UNAVAILABLE;
  // A refresh of the same target, or a retry, is not proven until it answers:
  // the profile's preference may have just been edited.
  else if (!sameTarget || loaded!.refreshKey !== refreshKey || loaded!.attempt !== attempt)
    routing = LOADING;
  else if (!loaded!.profiles)
    routing = { status: "failed", ...(loaded!.error ? { message: loaded!.error } : {}) };
  else routing = { status: "ready", profiles: loaded!.profiles };
  return { profiles, routing, retry };
}

/**
 * The routing state that applies to `bucket`. The loaded list describes only
 * the currently visible conversation; any other bucket (an async send after
 * the view moved, a stale callback) has no proven snapshot and must wait.
 */
export function profileRoutingForBucket(
  routing: SessionProfileRouting,
  bucket: string,
  activeBucket: string,
): SessionProfileRouting {
  return bucket === activeBucket || (routing.status === "unavailable" && routing.everywhere)
    ? routing
    : LOADING;
}

const EMPTY_PROFILES: SessionWorkspaceProfile[] = [];
