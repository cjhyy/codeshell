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
  inputAccepted(submission: string): void;
}

/** Main's side of a submission: checks around the provider input and an ack. */
export interface ExternalRuntimeSubmissionHooks {
  /** Revalidate host authority inside the actual queue, before any input/Goal mutation. */
  beforeInput: () => Promise<void>;
  /** Synchronous final socket/selection fence after the asynchronous checks. */
  assertInputOwner?: () => void;
  /** Observational ack only after the canonical user and journal have committed. */
  accepted: () => void;
}

type Check = () => void | Promise<void>;

/** Main-side token table behind `ExternalRuntimeMainCallbackPort`. */
export class ExternalRuntimeMainCallbacks implements ExternalRuntimeMainCallbackPort {
  private readonly starts = new Map<string, Check>();
  private readonly submissions = new Map<string, ExternalRuntimeSubmissionHooks>();
  private next = 0;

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
    return hooks ? this.registered(this.submissions, hooks, send) : send(undefined);
  }

  async authorizeStart(startAuthority: string): Promise<void> {
    const check = this.starts.get(startAuthority);
    if (!check) throw new Error("external runtime start authority expired");
    await check();
  }

  async authorizeInput(submission: string): Promise<void> {
    const hooks = this.submissions.get(submission);
    if (!hooks) throw new Error("external runtime submission expired");
    await hooks.beforeInput();
    // Main's last synchronous fence; the runtime submits right after this returns.
    hooks.assertInputOwner?.();
  }

  inputAccepted(submission: string): void {
    this.submissions.get(submission)?.accepted();
  }

  private async registered<V, T>(
    table: Map<string, V>,
    value: V,
    run: (token: string) => Promise<T>,
  ): Promise<T> {
    const token = `main-${++this.next}`;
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
): { beforeInput(): Promise<void>; accepted(): void } | undefined {
  if (submission === undefined) return undefined;
  if (!port) throw new Error("external runtime has no Main callbacks for this submission");
  return {
    beforeInput: () => port.authorizeInput(submission),
    accepted: () => port.inputAccepted(submission),
  };
}
