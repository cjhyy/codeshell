import { randomUUID } from "node:crypto";
import type { WorkspaceContext } from "../workspace/workspace-context.js";

export const MAX_BACKGROUND_PARK_MS = 60 * 60 * 1_000;
export const MAX_READINESS_TARGETS = 4;

export type BackgroundWaitKind = "shell" | "subagent" | "job";
export type BackgroundWaitState =
  | "running"
  | "ready"
  | "completed"
  | "failed"
  | "cancelled"
  | "unavailable"
  | "condition_unreachable";

export interface BackgroundWaitSnapshot {
  work_ref: string;
  shell_delivery?: import("./background-shell-delivery.js").ShellDeliveryRef;
  status: BackgroundWaitState;
  exit_code?: number;
  signal?: string;
}

const fingerprints = new WeakMap<object, string>();

/** A live owner record issues one reference. Reusing an ID does not reuse its reference. */
export function backgroundWaitRef(kind: BackgroundWaitKind, id: string, entry: object): string {
  let reference = fingerprints.get(entry);
  if (!reference) {
    reference = `bg1.${kind}.${Buffer.from(id).toString("base64url")}.${randomUUID()}`;
    fingerprints.set(entry, reference);
  }
  return reference;
}

export function readBackgroundWaitRef(
  reference: string,
): { kind: BackgroundWaitKind; id: string } | undefined {
  const match = /^bg1\.(shell|subagent|job)\.([A-Za-z0-9_-]{1,684})\.[0-9a-f-]{36}$/.exec(
    reference,
  );
  if (!match) return;
  const [, kind, encoded] = match;
  const id = Buffer.from(encoded!, "base64url").toString();
  if (Buffer.from(id).toString("base64url") !== encoded) return;
  return { kind: kind as BackgroundWaitKind, id };
}

export type BackgroundWaitResult = {
  status: "satisfied" | "timed_out" | "cancelled" | "unavailable" | "condition_unreachable";
  targets: BackgroundWaitSnapshot[];
};

export function resolveBackgroundWait(
  targets: BackgroundWaitSnapshot[],
  match: "all" | "any",
  expired = false,
  aborted = false,
): BackgroundWaitResult | undefined {
  if (aborted) return { status: "cancelled", targets };
  const finished = targets.filter(
    ({ status }) =>
      status === "ready" || status === "completed" || status === "failed" || status === "cancelled",
  ).length;
  const unavailable = targets.filter(({ status }) => status === "unavailable").length;
  if (match === "any" ? finished > 0 : finished === targets.length)
    return { status: "satisfied", targets };
  const unreachable = targets.filter(({ status }) => status === "condition_unreachable").length;
  if (unreachable > 0 && (match === "all" || unreachable + unavailable === targets.length)) {
    return { status: "condition_unreachable", targets };
  }
  if (expired) return { status: "timed_out", targets };
  if (match === "any" ? unavailable === targets.length : unavailable > 0)
    return { status: "unavailable", targets };
}

export interface BackgroundParkRequest {
  origin: string;
  cwd: string;
  workspaceKey?: string;
  permissionMode: "default" | "dontAsk" | "plan";
  refs: string[];
  readiness?: Record<string, string>;
  match: "all" | "any";
  timeoutMs: number;
}

export function backgroundParkWorkspaceKey(workspace?: WorkspaceContext): string | undefined {
  if (!workspace) return;
  return JSON.stringify([
    workspace.projectId,
    workspace.projectRevision,
    workspace.sessionMainRootId,
    workspace.rootsDigest,
  ]);
}

export type PrepareBackgroundPark = (
  request: BackgroundParkRequest,
) => { id: string; activate(): boolean } | undefined;

interface BackgroundWaitOptions {
  snapshot(): BackgroundWaitSnapshot[];
  observe(listener: () => void): () => void;
  match: "all" | "any";
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Subscribe before reading, then settle once on change, deadline, or cancellation. */
export async function waitForBackgroundWork({
  snapshot,
  observe,
  match,
  timeoutMs,
  signal,
}: BackgroundWaitOptions): Promise<BackgroundWaitResult> {
  let resolve!: (value: BackgroundWaitResult) => void;
  const result = new Promise<BackgroundWaitResult>((done) => {
    resolve = done;
  });
  let queued = false;
  const check = (expired = false) => {
    const outcome = resolveBackgroundWait(snapshot(), match, expired, signal?.aborted);
    if (outcome) resolve(outcome);
  };
  const dispose = observe(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      check();
    });
  });
  const abort = () => check();
  const timer = setTimeout(() => check(true), timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    check();
    return await result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    dispose();
  }
}
