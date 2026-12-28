import { WAITING_FOR_USER_MESSAGE } from "./input-gate-policy.js";

type RequestId = string | number;

interface OpenCall {
  progressToken?: RequestId;
  progress: number;
  message?: string;
  timer?: ReturnType<typeof setInterval>;
}

/** The requests whose client still waits for an answer: from their arrival until
 * they are answered or given up. A client that asked for progress hears of its
 * request all the while, wherever it is held up. One that hears nothing gives
 * up, and its model may then repeat an action that is still going to happen. */
export class OpenCalls {
  private readonly calls = new Map<RequestId, OpenCall>();

  constructor(
    private readonly notify: (notification: object) => void,
    private readonly everyMs: number,
  ) {}

  begin(id: RequestId, progressToken: RequestId | undefined): void {
    this.end(id);
    const call: OpenCall = { progressToken, progress: 0 };
    this.calls.set(id, call);
    if (progressToken === undefined) return;
    call.timer = setInterval(() => this.tell(call), this.everyMs);
    call.timer.unref();
  }

  has(id: RequestId): boolean {
    return this.calls.has(id);
  }

  /** Whether a person is being asked about this request. Its client hears so at once. */
  asking(id: RequestId, asking: boolean): void {
    const call = this.calls.get(id);
    if (!call) return;
    call.message = asking ? WAITING_FOR_USER_MESSAGE : undefined;
    if (asking) this.tell(call);
  }

  /** False when it was over already. */
  end(id: RequestId): boolean {
    clearInterval(this.calls.get(id)?.timer);
    return this.calls.delete(id);
  }

  clear(): void {
    for (const id of [...this.calls.keys()]) this.end(id);
  }

  private tell(call: OpenCall): void {
    const { progressToken, message } = call;
    if (progressToken === undefined) return;
    this.notify({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken, progress: ++call.progress, ...(message ? { message } : {}) },
    });
  }
}
