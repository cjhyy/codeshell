import type { PermissionMode } from "@cjhyy/code-shell-core";
import type { FeatureFlagOverrides } from "@cjhyy/code-shell-core/extension";
import type { ExternalHostMcpServer } from "@cjhyy/code-shell-capability-coding/external-runtimes";

export interface NativeRuntimeOffer {
  servers: ExternalHostMcpServer[];
  instructions: string;
  /** Exact server and tool names whose native driver already enforces each call's input gate. */
  gatedTools: Array<{ serverName: string; toolName: string }>;
}
export interface NativeRuntimeOfferInput {
  sessionId: string;
  restricted: boolean;
  planMode?: boolean;
  permissionMode?: PermissionMode;
  canPrompt: boolean;
}
export interface NativeRuntimeApprovalCard {
  toolName: string;
  [key: string]: unknown;
}
type MaybeAsync<T> = T | Promise<T>;

/** Private per-session native declarations and approval presentation. The provider never supplies this policy. */
export interface ExternalNativeRuntimePolicy {
  offer(
    input: NativeRuntimeOfferInput,
    flags: FeatureFlagOverrides,
  ): MaybeAsync<NativeRuntimeOffer | undefined>;
  presentCodex(
    sessionId: string,
    card: NativeRuntimeApprovalCard,
  ): MaybeAsync<NativeRuntimeApprovalCard>;
  presentClaude(
    sessionId: string,
    prompt: { toolName: string; input: Record<string, unknown> },
  ): MaybeAsync<NativeRuntimeApprovalCard>;
}
