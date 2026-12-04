import type { LiveStreamEnvelope } from "./stream-envelope.js";

/** Native window and transport lifetimes. These bindings only cross the private Host port. */
export interface OutputAudiences {
  viewers?: string[];
  mimiSessionId?: string;
  windows: { id: number; revision: number }[];
}

export interface OwnedOutputHint {
  sessionId: string;
  seq: number;
  epoch: string;
  ownerWebContentsId: number;
  outputCursor?: string;
}

export type MobileOutput =
  | { type: "stream"; sessionId: string; epoch: string; seq: number; event: unknown }
  | { type: "raw"; line: string }
  | ({ type: "owned" } & OwnedOutputHint);

export type AudienceOutput =
  | { target: "mobile"; viewers: string[]; output: MobileOutput }
  | { target: "mimi"; id: number; revision: number; envelope: LiveStreamEnvelope };
