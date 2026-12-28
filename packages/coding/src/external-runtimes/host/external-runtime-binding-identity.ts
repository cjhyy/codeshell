import { createHash } from "node:crypto";
import { SessionManager } from "@cjhyy/code-shell-core/extension";
import { type SessionState } from "@cjhyy/code-shell-core/extension/host";
import type { ExternalRuntimeKind } from "../index.js";
import {
  externalRuntimeModelKeyFromProvider,
  parseExternalRuntimeModelKey,
  persistedExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import {
  inspectExternalRuntimeBinding,
  readExternalRuntimeConfirmation,
  writeExternalRuntimeConfirmation,
  type ExternalRuntimeBinding,
} from "./external-runtime-binding.js";
import { finishedExternally } from "./external-runtime-catch-up.js";
import { NO_PERSONA_PROFILE_BASIS } from "./external-runtime-profile-choice.js";

export type BindingTarget = Pick<ExternalRuntimeBinding, "kind" | "cwd" | "model" | "runtimeId">;
export type BindingSelection = BindingTarget &
  Pick<ExternalRuntimeBinding, "runtimeRevision" | "profileBasis">;
export type BindingRecord = Omit<ExternalRuntimeBinding, "version" | "updatedAt">;
export type BindingProof = BindingSelection & { sessionIdDigest: string };

type LegacyAcpTarget = { kind: "acp"; cwd: string; runtimeId: string; sessionIdDigest?: string };

interface Confirmation {
  version: 1;
  ownerSessionId: string;
  active?: BindingProof;
  legacyAcp?: LegacyAcpTarget;
  pending?: BindingProof[];
}

export function bindingUnavailable() {
  return Object.assign(new Error("The original external runtime session binding is unavailable"), {
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE" as const,
  });
}

export function bindingTarget(
  kind: ExternalRuntimeKind,
  cwd: string,
  model: string | undefined,
  admission?: { descriptor: { id: string }; revision: string },
): BindingSelection {
  const bindingModel =
    model && !admission
      ? parseExternalRuntimeModelKey(externalRuntimeModelKeyFromProvider(kind, model))?.model
      : model;
  return {
    kind,
    cwd,
    ...(bindingModel ? { model: bindingModel } : {}),
    ...(admission
      ? { runtimeId: admission.descriptor.id, runtimeRevision: admission.revision }
      : {}),
  };
}

export function sameBindingTarget(a: BindingTarget, b: BindingTarget): boolean {
  return a.kind === b.kind && a.cwd === b.cwd && a.runtimeId === b.runtimeId && a.model === b.model;
}

function digest(id: string): string {
  return createHash("sha256").update(JSON.stringify(id)).digest("hex");
}

export function bindingProof(record: BindingRecord): BindingProof {
  const { kind, cwd, model, runtimeId, runtimeRevision, runtimeSessionId } = record;
  return {
    kind,
    cwd,
    model,
    runtimeId,
    runtimeRevision,
    sessionIdDigest: digest(runtimeSessionId),
  };
}

export function bindingMatches(record: BindingRecord, proof: BindingProof): boolean {
  return (
    sameBindingTarget(record, proof) &&
    record.runtimeRevision === proof.runtimeRevision &&
    digest(record.runtimeSessionId) === proof.sessionIdDigest
  );
}

function isLegacyAcpTarget(value: unknown): value is LegacyAcpTarget {
  if (!value || typeof value !== "object") return false;
  const target = value as LegacyAcpTarget;
  return (
    target.kind === "acp" &&
    typeof target.cwd === "string" &&
    !!target.cwd &&
    typeof target.runtimeId === "string" &&
    /^[a-z][a-z0-9-]{0,62}$/.test(target.runtimeId) &&
    (target.sessionIdDigest === undefined ||
      (typeof target.sessionIdDigest === "string" && /^[a-f0-9]{64}$/.test(target.sessionIdDigest)))
  );
}

function isProof(value: unknown): value is BindingProof {
  if (!value || typeof value !== "object") return false;
  const p = value as BindingProof;
  return (
    (p.kind === "acp" || p.kind === "claude-code" || p.kind === "codex") &&
    typeof p.cwd === "string" &&
    p.cwd.length > 0 &&
    !p.cwd.includes("\0") &&
    (p.model === undefined || typeof p.model === "string") &&
    (p.kind !== "acp" || (p.model === undefined && p.runtimeId !== undefined)) &&
    (p.runtimeId === undefined
      ? p.runtimeRevision === undefined
      : typeof p.runtimeId === "string" &&
        /^[a-z][a-z0-9-]{0,62}$/.test(p.runtimeId) &&
        typeof p.runtimeRevision === "string" &&
        /^[a-f0-9-]{36}$/.test(p.runtimeRevision)) &&
    typeof p.sessionIdDigest === "string" &&
    /^[a-f0-9]{64}$/.test(p.sessionIdDigest)
  );
}

export function readBindingConfirmation(sessionId: string): Confirmation {
  try {
    const value = readExternalRuntimeConfirmation(sessionId) as Confirmation | undefined;
    if (value === undefined) return { version: 1, ownerSessionId: sessionId };
    if (
      value?.version === 1 &&
      value.ownerSessionId === sessionId &&
      (value.active === undefined || isProof(value.active)) &&
      (value.legacyAcp === undefined || isLegacyAcpTarget(value.legacyAcp)) &&
      (value.pending === undefined ||
        (Array.isArray(value.pending) && value.pending.every(isProof)))
    )
      return value;
  } catch {
    // An unreadable or foreign confirmation cannot authorize reading a provider session.
  }
  throw bindingUnavailable();
}

function legacyAcpTarget(state: SessionState | null | undefined): LegacyAcpTarget | undefined {
  const evidence = state?.externalAcpBinding;
  if (evidence) return { kind: "acp" as const, ...evidence };
  const model = parseExternalRuntimeModelKey(state?.model);
  if (state?.provider === "acp" && state.runId && model?.kind === "acp" && model.runtimeId) {
    return {
      kind: "acp" as const,
      runtimeId: model.runtimeId,
      cwd: state.workspace?.root ?? state.cwd,
    };
  }
}

/** Preserve the only older ACP identity signal before another recorder changes model state. */
export function preserveLegacyAcpTarget(state: SessionState): void {
  if (state.externalAcpBinding) return;
  const legacyAcp = legacyAcpTarget(state);
  if (!legacyAcp) return;
  const confirmation = readBindingConfirmation(state.sessionId);
  if (!confirmation.active && !confirmation.legacyAcp) {
    writeExternalRuntimeConfirmation(state.sessionId, { ...confirmation, legacyAcp });
  }
}

function inspectOwnedBinding(sessionId: string) {
  const state = SessionManager.readSessionState(sessionId);
  if (state && state.sessionId !== sessionId) throw bindingUnavailable();
  const record = inspectExternalRuntimeBinding(sessionId);
  const confirmation = readBindingConfirmation(sessionId);
  const legacy = confirmation.active
    ? undefined
    : (confirmation.legacyAcp ?? legacyAcpTarget(state));
  const confirmedRecord =
    confirmation.active &&
    record &&
    record.ownerSessionId === sessionId &&
    bindingMatches(record, confirmation.active);
  const readableLegacy =
    record &&
    record.ownerSessionId === undefined &&
    !confirmation.active &&
    (!legacy ||
      (sameBindingTarget(record, legacy) &&
        (legacy.sessionIdDigest === undefined ||
          digest(record.runtimeSessionId) === legacy.sessionIdDigest)));
  const binding = confirmedRecord || readableLegacy ? record : undefined;
  const active = confirmation.active ?? legacy ?? binding;
  if (!active && record?.ownerSessionId !== undefined) throw bindingUnavailable();
  return { binding, active, pending: confirmation.pending };
}

export function profileChanged() {
  return Object.assign(
    new Error("The digital human changed; this conversation continues in a new runtime thread"),
    { code: "EXTERNAL_RUNTIME_PROFILE_CHANGED" as const },
  );
}

type ProfileSwitch = "changed" | "legacy";
/** Last start decision per Session that left an old persona thread behind. */
const profileSwitches = new Map<string, ProfileSwitch>();

/** Consume the visible persona-switch notice recorded by the latest start decision. */
export function takeExternalProfileSwitch(sessionId: string): ProfileSwitch | undefined {
  const value = profileSwitches.get(sessionId);
  profileSwitches.delete(sessionId);
  return value;
}

function profileSwitch(saved: string | undefined, current: string | undefined) {
  if (current === undefined || saved === current) return undefined;
  // An older binding has no evidence; only a persona-free selection may continue it.
  if (saved === undefined) return current === NO_PERSONA_PROFILE_BASIS ? undefined : "legacy";
  return "changed";
}

/**
 * The Session already runs on this target, but no runtime finished its last run: requiring a
 * continuation would protect a provider conversation that never got far enough to be saved.
 */
function neverContinued(sessionId: string, target: BindingSelection): boolean {
  if (target.runtimeId || target.kind === "acp") return false;
  const state = SessionManager.readSessionState(sessionId);
  const saved = parseExternalRuntimeModelKey(persistedExternalRuntimeModelKey(state));
  if (saved?.kind !== target.kind || saved.model !== (target.model ?? "default")) return false;
  const { transcript } = new SessionManager().resume(sessionId);
  return !finishedExternally(transcript.getEvents(), state?.runId);
}

/** Approval revision is an identity fence, never evidence of selecting a different target. */
export function resolveRuntimeBinding(
  sessionId: string,
  target: BindingSelection,
  canResume: boolean,
  required: boolean,
): string | undefined {
  const { binding, active, pending } = inspectOwnedBinding(sessionId);
  profileSwitches.delete(sessionId);
  const matches =
    binding &&
    sameBindingTarget(binding, target) &&
    binding.runtimeRevision === target.runtimeRevision;
  const switched = matches ? profileSwitch(binding.profileBasis, target.profileBasis) : undefined;
  if (matches && canResume && !switched) return binding.runtimeSessionId;
  if (switched && target.kind !== "acp") {
    // Keep the business history; never answer from the old persona's thread.
    if (required) throw profileChanged();
    profileSwitches.set(sessionId, switched);
    return undefined;
  }
  if (
    (required && !neverContinued(sessionId, target)) ||
    (active && sameBindingTarget(active, target) && (!binding || target.kind === "acp")) ||
    pending?.some((entry) => sameBindingTarget(entry, target))
  )
    throw bindingUnavailable();
}

export function activeBindingRuntimeId(sessionId: string): string | undefined {
  return inspectOwnedBinding(sessionId).active?.runtimeId;
}
