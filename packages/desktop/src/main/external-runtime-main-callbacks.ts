import type { ExternalRuntimeReceipt } from "./external-runtime-receipt.js";

/**
 * Callbacks Main keeps while the external runtime acts on its request.
 *
 * Requests stay plain data: a start or submission names its Main-side checks
 * by token, and the runtime calls back through `ExternalRuntimeMainCallbackPort`.
 * A token is valid only while the Main call that registered it is in flight.
 */

/** What the runtime may call back into Main. */
export interface ExternalRuntimeMainCallbackPort {
  /** Rechecks a start's caller authority; throws when it is gone. */
  authorizeStart(startAuthority: string): Promise<void>;
  /** Revalidates a submission inside its queue slot, before any input/Goal mutation. */
  authorizeInput(submission: string): Promise<void>;
  /** Observational ack once the canonical user and journal have committed. */
  inputAccepted(submission: string, receipt?: ExternalRuntimeReceipt): void;
}

/** Main's side of a submission: checks around the provider input and an ack. */
export interface ExternalRuntimeSubmissionHooks {
  /** Set by the Host port on a workbench send. Legacy Main IPC has no negotiated version. */
  sessionProtocol?: 2 | 3;
  /** Revalidate host authority inside the actual queue, before any input/Goal mutation. */
  beforeInput: () => Promise<void>;
  /** Synchronous final socket/selection fence after the asynchronous checks. */
  assertInputOwner?: () => void;
  /** Observational ack only after the canonical user and journal have committed. */
  accepted: (receipt?: ExternalRuntimeReceipt) => void;
}

type Check = () => void | Promise<void>;

/** Main-side token table behind `ExternalRuntimeMainCallbackPort`. */
export class ExternalRuntimeMainCallbacks implements ExternalRuntimeMainCallbackPort {
  private readonly starts = new Map<string, Check>();
  private readonly submissions = new Map<
    string,
    { hooks: ExternalRuntimeSubmissionHooks; authorized: boolean; accepted: boolean }
  >();

  /** Checks once in Main, then answers the runtime's callbacks until `start` settles. */
  async aroundStart<T>(
    authorize: Check | undefined,
    start: (startAuthority: string | undefined) => Promise<T>,
  ): Promise<T> {
    if (!authorize) return start(undefined);
    await authorize();
    return this.registered(this.starts, authorize, start);
  }

  aroundSubmission<T>(
    hooks: ExternalRuntimeSubmissionHooks | undefined,
    send: (submission: string | undefined) => Promise<T>,
  ): Promise<T> {
    return hooks
      ? this.registered(this.submissions, { hooks, authorized: false, accepted: false }, send)
      : send(undefined);
  }

  async authorizeStart(startAuthority: string): Promise<void> {
    const check = this.starts.get(startAuthority);
    if (!check) throw new Error("external runtime start authority expired");
    await check();
  }

  async authorizeInput(submission: string): Promise<void> {
    const entry = this.submissions.get(submission);
    if (!entry) throw new Error("external runtime submission expired");
    await entry.hooks.beforeInput();
    // Main's last synchronous fence; the runtime submits right after this returns.
    entry.hooks.assertInputOwner?.();
    entry.authorized = true;
  }

  observeInputAccepted(input: unknown): void {
    if (typeof input === "string") {
      this.inputAccepted(input);
      return;
    }
    const data = input as { token?: unknown; receipt?: Partial<ExternalRuntimeReceipt> } | null;
    const receipt = data?.receipt;
    if (
      typeof data?.token === "string" &&
      typeof receipt?.operationId === "string" &&
      typeof receipt.sessionId === "string" &&
      typeof receipt.turnId === "string"
    )
      this.inputAccepted(data.token, {
        operationId: receipt.operationId,
        sessionId: receipt.sessionId,
        turnId: receipt.turnId,
        ...(receipt.outputReferenced === true ? { outputReferenced: true } : {}),
      });
  }

  inputAccepted(submission: string, receipt?: ExternalRuntimeReceipt): void {
    const entry = this.submissions.get(submission);
    if (!entry?.authorized || entry.accepted) return;
    entry.accepted = true;
    entry.hooks.accepted(receipt);
  }

  private async registered<V, T>(
    table: Map<string, V>,
    value: V,
    run: (token: string) => Promise<T>,
  ): Promise<T> {
    const token = crypto.randomUUID();
    table.set(token, value);
    try {
      return await run(token);
    } finally {
      table.delete(token);
    }
  }
}

/** The runtime-side hooks for a submission token. */
export function submissionHooks(
  port: ExternalRuntimeMainCallbackPort | undefined,
  submission: string | undefined,
): ExternalRuntimeSubmissionHooks | undefined {
  if (submission === undefined) return undefined;
  if (!port) throw new Error("external runtime has no Main callbacks for this submission");
  return {
    beforeInput: () => port.authorizeInput(submission),
    accepted: (receipt) => port.inputAccepted(submission, receipt),
  };
}
