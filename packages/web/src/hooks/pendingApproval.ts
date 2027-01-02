import type { Risk } from "../lib/riskClassify.js";

/** An approval or question card the phone can answer. */
export interface PendingApproval {
  requestId: string;
  /** The lead displaying this prompt. The producer remains sessionId. */
  relayedBy?: { sessionId: string; teamId: string; projectId: string; hostId: string };
  sessionId?: string;
  /** The run that asked carries out an assignment of this team's lead. */
  assignment?: { teamId: string };
  connectionId?: string;
  generation?: number;
  /** Deadline translated to the local clock from the Host delivery timestamp. */
  expiresAt?: number;
  /** Set for cc-room (external claude CLI) approvals — routes the response via
   *  respondCcApproval(roomId, …) instead of the session approval path. */
  roomId?: string;
  /** Where the Host records this request, when it said so. */
  item?: { turnId: string; itemId: string };
  /** Kept on screen from before a disconnect. It cannot be answered until the
   *  Host confirms that it is still waiting. */
  offline?: boolean;
  /** A write on the socket has no authority to close this prompt. */
  submitted?: boolean;
  /** The Host refused the response sent for this card; it can be answered again. */
  error?: string;
  toolName: string;
  description: string;
  summary: string;
  /** Escaped, redacted presentation for tool calls. Questions have their own UI. */
  parameters?: string;
  tooLong?: boolean;
  risk: Risk;
  /** AskUser options, when this is an AskUser approval. */
  options?: string[];
  /** When true, the user must pick an option (no free text). */
  optionsOnly?: boolean;
  /** CLI AskUserQuestion asking several questions in one request. They are
   *  answered together: the request accepts exactly one response. */
  questions?: Array<{ question: string; header?: string; options: string[]; multiSelect: boolean }>;
  /** A nonblocking question remains answerable after the run ends. */
  asynchronous?: boolean;
  /** A model question: Skip declines it without an answer (no 拒绝 semantics). */
  skippable?: boolean;
  /** Its `expiresAt` auto-resolves unless the user keeps waiting (一直等). */
  keepWaitable?: boolean;
  /** What a timeout picks; absent means the question is skipped. */
  recommended?: string;
  /** Each recommended option label (a multi-select default joins several). */
  recommendedOptions?: string[];
  /** True for path-scoped tools (Read/Edit/Write/…) → show file/dir scope. */
  pathScoped: boolean;
  /** Host-generated card (not a CLI tool call): a one-time room mode approval. */
  purpose?: "room-permission-mode";
}
