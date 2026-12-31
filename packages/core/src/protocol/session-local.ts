import type { AgentClient } from "./client.js";
import type { SessionControl, SessionControlResult } from "./session-v2.js";
import type { RunParams, RunResult } from "./types.js";

export type LocalSessionInput = RunParams;
export type LocalSessionResult = RunResult;
export type LocalSessionGoals = Pick<
  AgentClient,
  "goalGetState" | "goalUpdate" | "goalDelete" | "goalClear"
>;

/** In-process capability surface. The private RPC client, transport and engine
 * are owned by the local Host. UI callers cannot construct a worker request. */
export type LocalSessionPort = Pick<
  AgentClient,
  | "query"
  | "configure"
  | "inject"
  | "approve"
  | "keepWaiting"
  | "onApprovalRequest"
  | "offApprovalRequest"
  | "onApprovalResolved"
  | "offApprovalResolved"
  | "onStreamEvent"
  | "offStreamEvent"
> & {
  /** Resolve settings and acquire the local Session before the UI changes its selection. */
  selectSession?(sessionId: string): Promise<void | { model: string; maxContextTokens: number }>;
  submit(input: RunParams, accepted: () => void, onResponse?: () => void): Promise<RunResult>;
  control(
    sessionId: string,
    action: SessionControl,
    reason?: string,
  ): Promise<SessionControlResult>;
  close(): void;
};
