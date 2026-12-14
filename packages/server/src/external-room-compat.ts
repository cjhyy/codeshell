import {
  CodexRoomAgent as CodexDriver,
  ResidentAgentProcess as ResidentDriver,
  type CodexRoomAgentOptions as CodexOptions,
  type ResidentAgentOptions as ResidentOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import { roomProcessTransport } from "@cjhyy/code-shell-host/external-rooms";
import type { RoomProcessLauncher } from "@cjhyy/code-shell-host/external-rooms";

export {
  buildControlResponse,
  CODEX_FORKED_NOTICE,
  codexArgsForTurn,
  codexResumeBlockedByWriter,
  codexStderrError,
  extractThreadId,
  parseCodexJsonLine,
  parseStreamJsonLine,
  pathWithCommonBins,
  sandboxForMode,
  sealEventOnExit,
  type ControlDecision,
  type ResidentAgentEvent,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";

export type CodexRoomAgentOptions = Omit<CodexOptions, "process"> & {
  launch?: RoomProcessLauncher;
};
export type ResidentAgentOptions = Omit<ResidentOptions, "process"> & {
  launch?: RoomProcessLauncher;
};

export class CodexRoomAgent extends CodexDriver {
  constructor({ launch, ...options }: CodexRoomAgentOptions) {
    super({ ...options, process: roomProcessTransport(launch) });
  }
}

export class ResidentAgentProcess extends ResidentDriver {
  constructor({ launch, ...options }: ResidentAgentOptions) {
    super({ ...options, process: roomProcessTransport(launch) });
  }
}
