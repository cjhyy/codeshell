import { createHash } from "node:crypto";
import { composeRunSystemPrompt } from "@cjhyy/code-shell-core/internal";
import type { ImmediateDelegationRequest } from "@cjhyy/code-shell-pet/protocol";
import { GATEWAY_REPLY_TOOL_NAME, PET_BEHAVIOR_PROFILE } from "@cjhyy/code-shell-pet";
import { PET_MANAGER_TOOL_CATALOG } from "@cjhyy/code-shell-pet/capability";
import type { SessionDirectoryReply } from "@cjhyy/code-shell-pet/disclosure";
import type { ExternalRuntimeToolProfile } from "./external-runtime-tool-profile.js";

export type ExternalMimiSessionsRead = (
  id: string,
  args: Record<string, unknown>,
) => Promise<SessionDirectoryReply>;

/**
 * Serializable tool restriction a start request carries. The runtime side
 * turns it into an `ExternalRuntimeToolProfile`, so the run services and the
 * results they report live where the runtime runs, not in the caller.
 */
export type ExternalRuntimeToolPreset =
  /** Hidden, tool-free one-question Session: a notice reply, or one Focus organize batch. */
  | { preset: "pet-notice-reply" | "focus-organize"; instructions: string }
  /** Mimi's chat manager with the Pet profile; `tools` narrows its catalog. */
  | { preset: "pet-manager"; tools?: string[]; profileParams?: Record<string, unknown> };

/** Stable identity: what only a restart can change. Per-run params are not part of it. */
export function externalToolPresetId(preset: ExternalRuntimeToolPreset): string {
  if (preset.preset !== "pet-manager")
    return preset.preset === "pet-notice-reply" ? "pet-notice-reply-interpreter" : "focus-organize";
  const voice = preset.profileParams?.stableContext;
  const voiceId =
    typeof voice === "string" && voice
      ? ":" + createHash("sha256").update(voice).digest("hex")
      : "";
  return `pet-manager:${managerCatalog(preset)
    .map((tool) => tool.definition.name)
    .join(",")}${voiceId}`;
}

function managerCatalog(preset: Extract<ExternalRuntimeToolPreset, { preset: "pet-manager" }>) {
  if (!preset.tools) return PET_MANAGER_TOOL_CATALOG;
  const allowed = new Set(preset.tools);
  return PET_MANAGER_TOOL_CATALOG.filter((tool) => allowed.has(tool.definition.name));
}

interface RunState {
  params: Record<string, unknown>;
  services: Record<string, unknown>;
  result: Record<string, unknown>;
  reporting: boolean;
}

/** Per-session run services for presets; one run spans an `ensure` and its `send`. */
export class ExternalRuntimeToolPresets {
  private readonly runs = new Map<string, RunState>();
  constructor(
    private readonly delegate?: ImmediateDelegationRequest,
    private readonly sessionsRead?: ExternalMimiSessionsRead,
  ) {}

  /** Fresh run services for the next turn; earlier results are discarded. */
  beginRun(sessionId: string, preset: ExternalRuntimeToolPreset | undefined): void {
    if (preset?.preset !== "pet-manager") {
      this.runs.delete(sessionId);
      return;
    }
    const state: RunState = {
      params: preset.profileParams ?? {},
      services: {},
      result: {},
      reporting: true,
    };
    state.services = PET_BEHAVIOR_PROFILE.createRunServices!({
      profileParams: state.params,
      reportResult: (key, value) => {
        if (state.reporting) state.result[key] = value;
      },
    });
    if (this.delegate && typeof state.params.immediateDelegationToken === "string") {
      const delegate = this.delegate;
      const request: ImmediateDelegationRequest = async (id, args) => {
        if (id !== sessionId || this.runs.get(id) !== state || !state.reporting)
          throw Error("External manager invocation expired");
        return delegate(id, args);
      };
      state.services.immediateDelegationRequest = request;
    }
    const token = state.params.sessionsDirectoryToken;
    if (typeof token === "string") {
      state.services.petSessionsDirectory = async (query: unknown) => {
        if (!this.sessionsRead || this.runs.get(sessionId) !== state || !state.reporting)
          throw Error("External manager Sessions invocation expired");
        const result = await this.sessionsRead(sessionId, { token, query });
        if (this.runs.get(sessionId) !== state || !state.reporting)
          throw Error("External manager Sessions invocation expired");
        return result;
      };
    }
    this.runs.set(sessionId, state);
  }

  /** Stops reporting and hands back what the run reported, if anything. */
  captureResult(sessionId: string): (() => Record<string, unknown> | undefined) | undefined {
    const state = this.runs.get(sessionId);
    if (!state) return undefined;
    return () => {
      state.reporting = false;
      return Object.keys(state.result).length ? { ...state.result } : undefined;
    };
  }

  /** The profile a runtime uses. Services and visibility read the current run. */
  profile(
    sessionId: string,
    preset: ExternalRuntimeToolPreset | undefined,
  ): ExternalRuntimeToolProfile | undefined {
    if (!preset) return undefined;
    const id = externalToolPresetId(preset);
    if (preset.preset !== "pet-manager") {
      return {
        id,
        catalog: [],
        instructions: preset.instructions,
        context: {},
        services: () => ({}),
        visibility: () => ({ behaviorProfile: "pet" }),
        readOnly: true,
        disableMemory: true,
        sessionKind: "pet",
        maxToolCalls: 1,
      };
    }
    return {
      id,
      catalog: managerCatalog(preset),
      instructions: composeRunSystemPrompt({
        baseSystemPrompt: PET_BEHAVIOR_PROFILE.systemPromptAppend ?? "",
        profile: PET_BEHAVIOR_PROFILE,
        profileParams: preset.profileParams ?? {},
      }),
      context: {},
      services: () => this.runs.get(sessionId)?.services ?? {},
      visibility: () => ({
        behaviorProfile: PET_BEHAVIOR_PROFILE.id,
        profileMeta: PET_BEHAVIOR_PROFILE.buildVisibilityMeta?.(
          this.runs.get(sessionId)?.params ?? {},
        ),
      }),
      mimiHost: true,
      readOnly: true,
      disableMemory: true,
      sessionKind: "pet",
      maxToolCalls: PET_BEHAVIOR_PROFILE.maxTurns ?? 6,
      finalReplyToolNames: [GATEWAY_REPLY_TOOL_NAME],
      // Only an IM Gateway turn is granted the reply tool; every other source
      // (desktop, the phone app, host wakes) answers in assistant text.
      replyAsText: () => {
        const hostActions = this.runs.get(sessionId)?.params.hostActions;
        return !(Array.isArray(hostActions) && hostActions.includes("gatewayReply"));
      },
    };
  }
}
