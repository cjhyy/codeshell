import type {
  listRelatedClaudeSessions,
  probeClaudeCli,
} from "@cjhyy/code-shell-capability-coding/orchestration";

export type CliKind = "claude-code" | "codex";
export type CliList = {
  kind: CliKind;
  cwd: string;
  all?: boolean;
};
export type HostCcRoomRead = keyof CcRoomReads;
export interface CcRoomReads {
  "ccRoom/probe": {
    params: { kind: CliKind; force?: boolean };
    result: Awaited<ReturnType<typeof probeClaudeCli>>;
  };
  "ccRoom/sessions": {
    params: CliList;
    result: Awaited<ReturnType<typeof listRelatedClaudeSessions>>;
  };
}
export type ReadCcRoom = <K extends HostCcRoomRead>(
  method: K,
  input: CcRoomReads[K]["params"],
) => Promise<CcRoomReads[K]["result"]>;
export type NativeCcRoomReads = {
  [K in HostCcRoomRead]: { input: CcRoomReads[K]["params"]; result: CcRoomReads[K]["result"] };
};
