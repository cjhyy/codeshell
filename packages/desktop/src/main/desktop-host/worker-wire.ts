import type { AudienceOutput, OutputAudiences } from "../../shared/output-audiences.js";
import type { IpcMainEvent } from "electron";
import type { SessionSettingChoices } from "@cjhyy/code-shell-core/session-v2";
import type {
  HostWorkerRequest,
  ExternalWorkbenchRequest,
  WorkbenchAdmission,
  WorkbenchIngressAdapter,
} from "./ingress-wire.js";
import type { Snapshot } from "../SessionSnapshotStore.js";
import type { OutputMutation, OutputPublication } from "./stored-output.js";
import type {
  WorkerBridgeCore,
  WorkerExitInfo,
  WorkerRequestOptions,
  WorkerRpcOutcome,
} from "@cjhyy/code-shell-server/worker";

// This port is transferred only between Main and its utility. The renderer
// never receives its peer or gains access to these launch and response frames.
export interface HostedDesktopOutput {
  waitForFirstBinding?(): Promise<void>;
  readSnapshot(sessionId: string, sinceSeq?: number): Promise<Snapshot>;
  mutateOutput(command: OutputMutation): Promise<void>;
  onOutput(listener: (frame: OutputPublication) => void): () => void;
  /** Captured producers cannot publish into another utility after a restart. */
  captureGeneration(): () => boolean;
  legacyWorkbench(event: IpcMainEvent, line: string): boolean;
  setIngress(adapter: WorkbenchIngressAdapter): void;
  setDeltaInterest(all: boolean, sessions: string[]): void;
  setOutputAudiences(bindings: OutputAudiences): void;
  onAudienceOutput(listener: (outputs: AudienceOutput[]) => void): () => void;
}
export type DesktopWorkerDriver = { readonly hostedOutput?: HostedDesktopOutput } & Pick<
  WorkerBridgeCore,
  | "ensureWorker"
  | "hasChild"
  | "hasLiveWorker"
  | "canSend"
  | "workerGeneration"
  | "request"
  | "subscribeLines"
  | "sendLine"
  | "injectWorkerMessage"
  | "kill"
>;

export type WorkerCommand =
  | { type: "quick-chat-ready" }
  | { type: "renderer-admitted"; call: number; admission: WorkbenchAdmission }
  | { type: "output-audiences"; bindings: OutputAudiences }
  | { type: "delta-interest"; all: boolean; sessions: string[] }
  | { type: "output"; call: number; command: OutputMutation }
  | { type: "snapshot"; call: number; sessionId: string; sinceSeq: number }
  | { type: "start"; generation: number; cwd: string; env: NodeJS.ProcessEnv }
  | {
      type: "write";
      generation: number;
      line: string;
      mobileChat?: true;
      userInput?: true;
      /** A Host turn that creates its Session, with the Session's initial choices. */
      creates?: SessionSettingChoices;
    }
  | {
      type: "request";
      generation: number;
      call: number;
      method: string;
      params?: unknown;
      options: WorkerRequestOptions;
    }
  | { type: "stop"; generation: number };

export type WorkerNotice =
  | { type: "bound-input-ready" }
  | { type: "quick-chat-dispose"; call: number; sessionId: string }
  | { type: "renderer-prepare"; call: number; request: HostWorkerRequest | ExternalWorkbenchRequest }
  | { type: "renderer-settled"; line: string }
  | { type: "audience-output"; outputs: AudienceOutput[] }
  | { type: "frames"; frames: OutputPublication[] }
  | { type: "output-result"; call: number; snapshot?: Snapshot; error?: string }
  | { type: "started"; generation: number; pid?: number }
  | { type: "spawn-failed"; generation: number; message?: string }
  | { type: "exit"; generation: number; info: WorkerExitInfo }
  | { type: "line"; generation: number; line: string }
  | { type: "result"; call: number; outcome: WorkerRpcOutcome }
  | { type: "stderr"; generation: number; text: string };

export interface WorkerPort {
  postMessage(message: WorkerCommand | WorkerNotice): void;
  on(
    event: "message",
    listener: (event: { data: unknown; ports: { close(): void }[] }) => void,
  ): unknown;
  on(event: "close", listener: () => void): unknown;
  start(): void;
  close(): void;
}
