import type { DesktopAgentMethod } from "../../shared/desktop-agent-methods.js";
import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import type { RendererRunFacts } from "./renderer-run-facts.js";

export interface WorkbenchRequest {
  identity: DesktopHostIdentity;
  id: string;
  method: DesktopAgentMethod;
  params: Record<string, unknown>;
  /** Set by the Host from the port's negotiated session protocol, never by the window. */
  sessionProtocol?: 3;
  /** Private Host → Main attestation. Never copied from a field in params. */
  quickChat?: true;
}
/** The only command a paired viewer can issue through this private wire.
 * The Host has already bound the child to its parent and to a live view. */
export type HostWorkerRequest = WorkbenchRequest | {
  identity?: never;
  id: string;
  method: "agent/run";
  params: Record<string, unknown>;
  quickChat: true;
  sessionProtocol: 3;
};
export type ExternalWorkbenchRequest = Omit<WorkbenchRequest, "method"> & {
  method: "external/start";
  /** Only the Host can bind an external creation to a reserved input. */
  draftToken?: string;
};
export type WorkbenchAdmission =
  | { type: "dispatch"; id: string; generation: number; facts?: RendererRunFacts }
  | { type: "reply"; result?: unknown; error?: { code: number; message: string; data?: unknown } };

export interface WorkbenchIngressAdapter {
  prepare(request: HostWorkerRequest, assertCurrent: () => void): Promise<WorkbenchAdmission>;
  settled(line: string): Promise<void>;
}
