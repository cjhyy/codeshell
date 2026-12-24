import { createHash } from "node:crypto";
import { BUILTIN_TOOLS } from "@cjhyy/code-shell-core";
import { composeRunSystemPrompt } from "@cjhyy/code-shell-core/internal";
import type {
  ExternalImmediateDelegation,
  ExternalRuntimeMimi,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ExternalRuntimeToolProfile } from "./external-runtime-tool-profile.js";

export type ExternalMimiSessionsRead = (
  id: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

type ManagerCatalog = ExternalRuntimeMimi["manager"]["catalog"];

/**
 * Serializable tool restriction a start request carries. The runtime side
 * turns it into an `ExternalRuntimeToolProfile`, so the run services and the
 * results they report live where the runtime runs, not in the caller.
 */
export type ExternalRuntimeToolPreset =
  /** Hidden, tool-free one-question Session: a notice reply, or one Focus organize batch. */
  | { preset: "pet-notice-reply" | "focus-organize"; instructions: string }
  /** Mimi's chat manager with the Pet profile; `tools` narrows its catalog. */
  | { preset: "pet-manager"; tools?: string[]; profileParams?: Record<string, unknown> }
  /**
   * An unattended scheduled turn in an existing Session held to read-only: the
   * runtime's own tools are off and only Host read tools remain, each decided by
   * the Host. Nothing can ask for an approval or start nested execution.
   */
  | { preset: "automation-read-only" };

/** The only tools an unattended read-only scheduled turn keeps. */
export const AUTOMATION_READ_ONLY_TOOLS: readonly string[] = ["Read", "Glob", "Grep"];

/** Stable identity: what only a restart can change. Per-run params are not part of it. */
export function externalToolPresetId(
  preset: ExternalRuntimeToolPreset,
  managerTools: ManagerCatalog = [],
): string {
  if (preset.preset === "automation-read-only") return "automation-read-only";
  if (preset.preset !== "pet-manager")
    return preset.preset === "pet-notice-reply" ? "pet-notice-reply-interpreter" : "focus-organize";
  const voice = preset.profileParams?.stableContext;
  const voiceId =
    typeof voice === "string" && voice
      ? ":" + createHash("sha256").update(voice).digest("hex")
      : "";
  return `pet-manager:${managerCatalog(preset, managerTools)
    .map((tool) => tool.definition.name)
    .join(",")}${voiceId}`;
}

function managerCatalog(
  preset: Extract<ExternalRuntimeToolPreset, { preset: "pet-manager" }>,
  catalog: ManagerCatalog,
) {
  if (!preset.tools) return catalog;
  const allowed = new Set(preset.tools);
  return catalog.filter((tool) => allowed.has(tool.definition.name));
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
    private readonly delegate?: ExternalImmediateDelegation,
    private readonly sessionsRead?: ExternalMimiSessionsRead,
    private readonly manager?: ExternalRuntimeMimi["manager"],
  ) {}

  private requireManager(): ExternalRuntimeMimi["manager"] {
    if (!this.manager) throw new Error("This Host does not provide Mimi");
    return this.manager;
  }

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
    state.services = this.requireManager().profile.createRunServices!({
      profileParams: state.params,
      reportResult: (key, value) => {
        if (state.reporting) state.result[key] = value;
      },
    });
    if (this.delegate && typeof state.params.immediateDelegationToken === "string") {
      const delegate = this.delegate;
      const request: ExternalImmediateDelegation = async (id, args) => {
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
    const id = externalToolPresetId(preset, this.manager?.catalog);
    if (preset.preset === "automation-read-only") {
      // The user's own Session: no Pet kind, no Mimi controllers, its own memory.
      return {
        id,
        catalog: BUILTIN_TOOLS.filter((tool) =>
          AUTOMATION_READ_ONLY_TOOLS.includes(tool.definition.name),
        ),
        instructions:
          "This turn is an unattended scheduled task held to read-only: read and report only. " +
          "Do not try to edit files, run commands, ask the user or start other agents.",
        context: {},
        services: () => ({}),
        visibility: () => ({}),
        readOnly: true,
      };
    }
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
    const { profile, catalog, replyToolName } = this.requireManager();
    return {
      id,
      catalog: managerCatalog(preset, catalog),
      instructions: composeRunSystemPrompt({
        baseSystemPrompt: profile.systemPromptAppend ?? "",
        profile,
        profileParams: preset.profileParams ?? {},
      }),
      context: {},
      services: () => this.runs.get(sessionId)?.services ?? {},
      visibility: () => ({
        behaviorProfile: profile.id,
        profileMeta: profile.buildVisibilityMeta?.(this.runs.get(sessionId)?.params ?? {}),
      }),
      mimiHost: true,
      readOnly: true,
      disableMemory: true,
      sessionKind: "pet",
      maxToolCalls: profile.maxTurns ?? 6,
      finalReplyToolNames: [replyToolName],
      // Only an IM Gateway turn is granted the reply tool; every other source
      // (desktop, the phone app, host wakes) answers in assistant text.
      replyAsText: () => {
        const hostActions = this.runs.get(sessionId)?.params.hostActions;
        return !(Array.isArray(hostActions) && hostActions.includes("gatewayReply"));
      },
    };
  }
}
