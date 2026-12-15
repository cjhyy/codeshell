export const QUICK_PATH = "/api/v1/mobile-workbench/quick-chat";
export const QUESTION_LIMIT = 4000;
type Model = { label: string; token: string };
type Message = { role: "user" | "assistant"; content: string };
export type Question = { requestId: string; modelToken: string; messages: Message[] };
export type QuickReply = { status: number; body: unknown };
export type QuickRequest = (signal: AbortSignal, question?: Question) => Promise<QuickReply>;

type Turn = {
  id: string;
  model: string;
  question: string;
  answer: string;
  shortened: boolean;
  duplicate: boolean;
  truncated: boolean;
  sanitized: boolean;
};
type Issue =
  | "busy"
  | "interrupted"
  | "invalid"
  | "conflict"
  | "cancelled"
  | "timeout"
  | "failed"
  | "unknown";
type State = {
  status: "loading" | "offline" | "unsupported" | "unavailable" | "error" | "ready" | "sending";
  turns: Turn[];
  draft: string;
  model?: Model;
  issue?: Issue;
  changed?: boolean;
  uncertain?: boolean;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function prohibited(text: string) {
  return [...text].some((c) => {
    const n = c.charCodeAt(0);
    return (n < 32 && n !== 9 && n !== 10 && n !== 13) || n === 127;
  });
}
function modelOf(value: unknown): Model | undefined {
  if (!record(value)) return;
  const { label, token } = value;
  if (
    typeof label === "string" &&
    label.trim() &&
    [...label].length <= 80 &&
    !prohibited(label) &&
    !/[\r\n\t]/.test(label) &&
    typeof token === "string" &&
    /^[A-Za-z0-9_-]{22}$/.test(token)
  )
    return { label, token };
}

function capability(body: unknown) {
  if (!record(body) || body.schemaVersion !== 1 || body.available !== true || !record(body.limits))
    return;
  const { maxMessages, maxMessageChars, maxTotalChars, maxReplyChars, timeoutMs } = body.limits;
  if (
    maxMessages === 12 &&
    maxMessageChars === QUESTION_LIMIT &&
    maxTotalChars === 16000 &&
    maxReplyChars === 6000 &&
    timeoutMs === 60000
  )
    return modelOf(body.model);
}

// Keep the local transcript intact. Only complete, contiguous pairs go on the wire.
export function contextFor({ turns, draft }: Pick<State, "turns" | "draft">) {
  let length = [...draft].length;
  const problem =
    length > QUESTION_LIMIT
      ? "long"
      : prohibited(draft)
        ? "control"
        : !draft.trim()
          ? "blank"
          : undefined;
  const messages: Message[] = [{ role: "user", content: draft }];
  let i = turns.length;
  while (i && messages.length + 2 <= 12) {
    const { question, answer } = turns[i - 1];
    length += [...question].length + [...answer].length;
    if (length > 16000) break;
    messages.unshift({ role: "user", content: question }, { role: "assistant", content: answer });
    i--;
  }
  return { messages, problem, shortened: i > 0 };
}

function answerOf(body: unknown, question: Question, model: Model) {
  if (
    !record(body) ||
    body.schemaVersion !== 1 ||
    body.requestId !== question.requestId ||
    !record(body.reply)
  )
    return;
  const echoed = modelOf(body.model);
  const { content, truncated, sanitized } = body.reply;
  if (
    echoed?.token !== model.token ||
    echoed.label !== model.label ||
    typeof content !== "string" ||
    !content.trim() ||
    [...content].length > 6000 ||
    prohibited(content) ||
    [body.duplicate, truncated, sanitized].some((v) => v !== undefined && typeof v !== "boolean")
  )
    return;
  return {
    answer: content,
    duplicate: !!body.duplicate,
    truncated: !!truncated,
    sanitized: !!sanitized,
  };
}

const empty = (): State => ({ status: "offline", turns: [], draft: "" });

/** One sheet on one authenticated computer and workspace. No persistence or replay queue. */
export class QuickChat {
  private state = empty();
  private listeners = new Set<() => void>();
  private request?: QuickRequest;
  private flight?: AbortController;
  private retryId?: string;
  constructor(private readonly newId: () => string) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((f) => f());
  }
  private stop() {
    const pending = this.flight;
    this.flight = undefined;
    pending?.abort();
  }
  private uncertain(issue: Issue) {
    this.update({ status: "ready", issue, uncertain: true });
  }
  disconnect = () => {
    this.request = undefined;
    this.stop();
    if (this.state.status === "sending") this.uncertain("unknown");
    this.update({ status: "offline" });
  };
  dispose = () => {
    this.request = undefined;
    this.stop();
    this.retryId = undefined;
    this.state = empty();
    this.listeners.forEach((f) => f());
  };
  clear = () => {
    if (this.state.status === "sending") this.cancel();
    this.retryId = undefined;
    this.update({ draft: "", turns: [], issue: undefined, uncertain: false });
  };
  edit = (draft: string) => {
    if (this.state.status === "sending" || draft === this.state.draft) return;
    this.retryId = undefined;
    this.update({ draft, issue: this.state.uncertain ? this.state.issue : undefined });
  };
  cancel = () => {
    if (this.state.status !== "sending") return;
    this.stop();
    this.uncertain("cancelled");
  };
  confirm = () => {
    if (this.state.status === "ready")
      this.update({ uncertain: false, changed: false, issue: undefined });
  };
  connect(request: QuickRequest) {
    if (this.request === request) return;
    this.disconnect();
    this.request = request;
    return this.refresh();
  }
  refresh = async () => {
    if (!this.request || this.flight) return;
    const current = (this.flight = new AbortController());
    this.update({ status: "loading" });
    try {
      const { status, body } = await this.request(current.signal);
      if (this.flight !== current) return;
      if (status === 404) return this.update({ status: "unsupported" });
      if (
        status === 200 &&
        record(body) &&
        body.schemaVersion === 1 &&
        body.available === false &&
        body.reason === "model_unavailable"
      )
        return this.update({ status: "unavailable" });
      const model = status === 200 ? capability(body) : undefined;
      if (!model) return this.update({ status: "error" });
      const old = this.state.model;
      const changed = old && (old.token !== model.token || old.label !== model.label);
      if (changed) this.retryId = undefined;
      this.update({ status: "ready", model, changed: this.state.changed || changed });
    } catch {
      if (this.flight === current) this.update({ status: "error" });
    } finally {
      if (this.flight === current) this.flight = undefined;
    }
  };
  send = async () => {
    const { status, model, draft, turns, changed, uncertain } = this.state;
    if (
      !this.request ||
      this.flight ||
      !model ||
      status !== "ready" ||
      changed ||
      uncertain ||
      this.state.issue === "invalid"
    )
      return;
    const { messages, problem, shortened } = contextFor(this.state);
    if (problem) return;
    const current = (this.flight = new AbortController());
    this.update({ status: "sending", issue: undefined });
    try {
      const requestId = this.retryId ?? this.newId();
      this.retryId = undefined;
      const question = { requestId, modelToken: model.token, messages };
      const response = await this.request(current.signal, question);
      if (this.flight !== current) return;
      if (response.status !== 200) return this.reject(response, requestId);
      const reply = answerOf(response.body, question, model);
      if (!reply) return this.uncertain("unknown");
      const turn = { id: requestId, model: model.label, question: draft, shortened, ...reply };
      this.update({ turns: [...turns, turn], draft: "", status: "ready" });
    } catch {
      if (this.flight === current) this.uncertain("unknown");
    } finally {
      if (this.flight === current) this.flight = undefined;
    }
  };
  private reject({ status, body }: QuickReply, id: string) {
    if (status === 404) return this.update({ status: "unsupported" });
    if (!record(body)) return this.uncertain("unknown");
    const { code, retry } = body;
    if (retry === "same_request") {
      if (status === 409 && code === "model_changed") {
        const model = modelOf(body.model);
        return this.update({
          status: model ? "ready" : "error",
          changed: true,
          ...(model ? { model } : {}),
        });
      }
      if (status === 503 && code === "model_unavailable") {
        this.retryId = id;
        return this.update({ status: "unavailable" });
      }
      if ((status === 429 && code === "busy") || (status === 409 && code === "interrupted")) {
        this.retryId = id;
        return this.update({ status: "ready", issue: code });
      }
    }
    if (retry === "none") {
      if (status === 409 && code === "request_conflict")
        return this.update({ status: "ready", issue: "conflict" });
      if (
        (status === 400 && code === "invalid_request") ||
        (status === 413 && code === "payload_too_large")
      )
        return this.update({ status: "ready", issue: "invalid" });
    }
    if (retry === "new_request") {
      if (status === 409 && code === "model_changed")
        return this.update({ status: "error", changed: true, uncertain: true, issue: "unknown" });
      if (status === 504 && code === "timeout") return this.uncertain("timeout");
      if (status === 502 && code === "model_failed") return this.uncertain("failed");
      if (status === 409 && code === "interrupted") return this.uncertain("interrupted");
    }
    this.uncertain("unknown");
  }
}
