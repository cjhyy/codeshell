import type {
  SessionInput,
  SessionInputKey,
  SessionInputReceipt,
  SessionItem,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { check, code, type Connection } from "./protocol.js";
import { canonical, QueueRetries } from "./queue-retries.js";
import type { QueueAction, QueueSnapshot } from "./queue.js";

type Submit = SessionV3Result<"session-v2/sessions/submitInput">;
type Lookup = SessionV3Params<"session-v2/sessions/getInputReceipt">;
type Entry = {
  request: SessionInput;
  status: SessionInputReceipt["status"] | "sending" | "unsent";
  local?: "staged" | "retrying" | "posted" | "withoutReceipt";
  result?: Submit;
  flight?: Promise<Submit>;
  seen?: string;
  attempt?: symbol;
  retryId?: string;
};
const key = ({ hostId, projectId, sessionId, inputId, operationId }: SessionInputKey) => ({
  hostId,
  projectId,
  sessionId,
  inputId,
  operationId,
});
const identity = (input: SessionInputKey) => JSON.stringify(key(input));
const requiresClaim = ({ channel }: SessionInput) =>
  channel === "session" || channel === "work" || channel === "mobile";
/**
 * What one manual resend may differ in: the permission mode, which the Host
 * takes from the message it receives, and the ticket of a repeated upload.
 * Anything else is another input and needs its own key.
 */
function mobileIntent({ permissionMode: _mode, attachments, ...content }: SessionInput["input"]) {
  return canonical({
    ...content,
    attachments: Array.isArray(attachments)
      ? attachments.map((file) => {
          if (!file || typeof file !== "object" || Array.isArray(file)) return file;
          const { uploadId: _ticket, ...facts } = file;
          return facts;
        })
      : attachments,
  });
}
const mobileKey = ({ channel, inputId, operationId }: SessionInput) =>
  channel === "mobile" && inputId === operationId;
export type OptimisticInput = {
  clientMessageId: string;
  input: SessionInput["input"];
  status: Entry["status"];
  turnId?: string;
};

/**
 * Whether a failed submit proves that the Host registered nothing. A Host that
 * only failed (-32000), or a reply that cannot be read (-32603), proves
 * nothing, like a lost connection: then the receipt decides.
 */
export function inputNotSent(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("delivery" in error && error.delivery === "not_sent") return true;
  const reply = code(error);
  return typeof reply === "number" && reply !== -32000 && reply !== -32603;
}

/** Keep uncertain sends distinct from unsent input. No timer ever submits a command. */
export class Inputs {
  readonly retries = new QueueRetries();
  private entries = new Map<string, Entry>();
  private generation = 0;
  private confirmed = new Map<string, SessionInputReceipt>();
  private confirm(r: SessionInputReceipt) {
    if (r.status !== "accepted") return;
    this.confirmed.set(identity(r), r);
    if (this.confirmed.size > 512) this.confirmed.delete(this.confirmed.keys().next().value!);
  }
  constructor(
    private transport: () => Connection,
    private changed: () => void,
    private revoke: (id: string) => void,
  ) {}
  disconnect() {
    this.generation++;
    this.retries.clear();
    this.lookups.clear();
    for (const e of this.entries.values()) {
      if (e.status === "sending") e.status = e.local === "staged" ? "unsent" : "unknown";
      if (e.local === "retrying") e.local = "posted";
      e.flight = undefined;
    }
  }
  /** `keepUnanswered` spares what the person sent and no receipt or history has settled. */
  clear(id?: string, keepUnanswered = false) {
    this.retries.clear(id);
    for (const [k, e] of this.entries) {
      if (id !== undefined && e.request.sessionId !== id) continue;
      if (!keepUnanswered || e.seen || e.status === "accepted" || e.status === "rejected")
        this.entries.delete(k);
    }
    for (const [k, r] of this.confirmed)
      if (id === undefined || r.sessionId === id) this.confirmed.delete(k);
    for (const [token, { sessionId }] of this.lookups)
      if (id === undefined || sessionId === id) this.lookups.delete(token);
  }
  forgetHistory(id: string) {
    for (const [key, e] of this.entries)
      if (e.request.sessionId === id && e.seen && !e.flight) this.entries.delete(key);
  }
  private lookups = new Map<symbol, Lookup>();
  projectSessions(projectId: string) {
    const ids = new Set<string>();
    for (const { request } of this.entries.values())
      if (request.projectId === projectId) ids.add(request.sessionId);
    for (const r of this.confirmed.values()) if (r.projectId === projectId) ids.add(r.sessionId);
    for (const r of this.lookups.values()) if (r.projectId === projectId) ids.add(r.sessionId);
    return ids;
  }
  observe(id: string, items: SessionItem[], projectId?: string) {
    for (const i of items)
      if (i.type === "userMessage" && i.clientMessageId) {
        for (const e of this.entries.values())
          if (
            e.request.sessionId === id &&
            e.request.projectId === projectId &&
            e.request.inputId === i.clientMessageId
          )
            e.seen = i.turnId;
      }
  }
  visible(id: string, items: SessionItem[], projectId?: string): OptimisticInput[] {
    const real = new Set(
      items.flatMap((i) => (i.type === "userMessage" ? [i.clientMessageId] : [])),
    );
    const rows: OptimisticInput[] = [];
    for (const e of this.entries.values()) {
      const { inputId, input, sessionId } = e.request;
      if (
        sessionId !== id ||
        e.request.projectId !== projectId ||
        e.seen ||
        real.has(inputId) ||
        e.status === "rejected"
      )
        continue;
      const receipt = e.result?.receipt;
      rows.push({
        clientMessageId: inputId,
        input,
        status: e.status,
        turnId: receipt?.status === "accepted" ? receipt.turnId : undefined,
      });
    }
    return rows;
  }
  private reserve(request: SessionInput) {
    for (const e of this.entries.values())
      if (e.request.sessionId === request.sessionId)
        check(
          e.request.inputId !== request.inputId && e.request.operationId !== request.operationId,
          "Input identity conflict",
        );
    if (this.entries.size >= 512) {
      for (const [key, e] of this.entries)
        if (!e.flight && (e.seen || e.status === "rejected")) {
          this.entries.delete(key);
          break;
        }
      check(this.entries.size < 512, "Too many outstanding inputs");
    }
  }

  retry(key: SessionInputKey): SessionInput | undefined {
    const entry = this.entries.get(identity(key));
    if (entry?.local && !entry.seen && entry.status === "unsent")
      return JSON.parse(JSON.stringify(entry.request)) as SessionInput;
  }

  /** A refusal consumes the posted key. Restore only an explicitly staged draft. */
  private restoreRefused(entry: Entry, id = entry.retryId) {
    const { request } = entry;
    const k = identity(request);
    if (
      !id ||
      entry.seen ||
      entry.status === "accepted" ||
      this.entries.get(k) !== entry ||
      request.channel !== "work"
    )
      return;
    this.entries.delete(k);
    this.stage({ ...request, inputId: id, operationId: id }, () => false).unsent();
  }

  // Some transports own admission and the actual send (e.g. a native
  // creation command). Keep their display and receipt state here too,
  // without ever issuing a submit RPC on their behalf.
  stage(request: SessionInput, delivered: () => boolean) {
    const k = identity(request);
    const prior = this.entries.get(k);
    check(!this.confirmed.has(k), "Input already accepted");
    const retry = request.channel === "work" && this.retries.take(request);
    if (retry) check(!delivered(), "Input already delivered");
    if (prior) {
      const retryPosted = retry && prior.local === "posted" && prior.status === "unknown" && !prior.seen;
      check(
        (this.retry(request) || retryPosted) && canonical(prior.request) === canonical(request),
        "Input identity conflict",
      );
    } else this.reserve(request);
    const entry: Entry = {
      request: JSON.parse(JSON.stringify(request)),
      local: retry ? "retrying" : "staged",
      status: "sending",
    };
    this.entries.set(k, entry);
    const current = () => this.entries.get(k) === entry && !entry.seen;
    const finish = (status: "unsent" | "unknown" | "accepted") => {
      if (!current() || entry.status === "accepted" || entry.status === "rejected") return;
      entry.status = status;
      this.changed();
    };
    const verify = () => check(current() && entry.status === "sending" &&
      (retry ? entry.local === "retrying" && retry() && !delivered() : entry.local === "staged"));
    this.changed();
    return {
      verify,
      posted: (receipt = true) => {
        verify();
        entry.local = receipt ? "posted" : "withoutReceipt";
      },
      declined: () => {
        check(current() && entry.status === "sending" && entry.local === "withoutReceipt");
        entry.local = "staged";
      },
      unsent: () => {
        // A failed retry preflight says nothing about the original post.
        if (entry.local === "retrying") entry.local = "posted";
        finish(retry ? "unknown" : "unsent");
      },
      accepted: () => finish("accepted"),
      rejected: (id: string) => this.restoreRefused(entry, id),
      unknown: (retryId?: string) => {
        if (retryId) entry.retryId = retryId;
        if (entry.status === "rejected") return this.restoreRefused(entry);
        finish("unknown");
        if (current() && entry.local === "posted" && entry.status === "unknown")
          void this.lookup(key(entry.request)).catch(() => {});
      },
      discard: () => {
        if (current()) {
          this.entries.delete(k);
          this.changed();
        }
      },
    };
  }

  /** Only an input whose last receipt said the Host has no record of it. */
  withdraw(params: SessionInputKey): boolean {
    const id = identity(params);
    const e = this.entries.get(id);
    if (!e || e.local || e.flight || e.seen || e.status !== "unknown" ||
        e.result?.receipt.status !== "missing") return false;
    this.entries.delete(id);
    this.changed();
    return true;
  }

  /** Called before a queue action leaves; the result is applied to the Host's reply. */
  queueing(hostId: string, sessionId: string, action: QueueAction, resend: boolean) {
    const inputId =
      action.kind === "enqueue" ? action.item.inputId : action.kind === "cancel" ? action.id : "";
    const found = () =>
      [...this.entries.values()].find(
        ({ request }) =>
          mobileKey(request) &&
          request.hostId === hostId &&
          request.sessionId === sessionId &&
          request.inputId === inputId,
      );
    // Only an input whose last receipt said the Host has no record of it.
    const missing = (e?: Entry) =>
      !!e && !e.local && !e.flight && !e.seen && e.status === "unknown" &&
      e.result?.receipt.status === "missing";
    const entry = found();
    const payload = action.kind === "enqueue" && resend ? action.item.payload : undefined;
    if (payload && entry)
      check(mobileIntent(entry.request.input) === mobileIntent(payload), "Input identity conflict");
    const resent = !!payload && missing(entry);
    return (result: QueueSnapshot) => {
      const same = entry && entry === found() && missing(entry);
      this.retries.observe(action, result, resent && !!same);
      if (!same) return;
      // From here on this key means what the Host queued under it.
      if (resent) entry.request = { ...entry.request, input: JSON.parse(JSON.stringify(payload)) };
      // Taken back before it was sent again: nothing here is unconfirmed any more.
      else if (action.kind === "cancel") this.entries.delete(identity(entry.request));
      else return;
      this.changed();
    };
  }

  private record(e: Entry, reply: Submit) {
    const { receipt } = reply;
    check(identity(receipt) === identity(e.request), "Input receipt mismatch");
    if (e.status !== "accepted" && e.status !== "rejected") {
      this.confirm(receipt);
      e.status = (e.local || requiresClaim(e.request)) && receipt.status === "missing"
        ? "unknown" : receipt.status;
      e.result = reply;
      if (receipt.status === "rejected") this.restoreRefused(e);
      this.changed();
    }
    return e.result!;
  }
  known(params: Lookup) {
    const id = identity(params);
    return this.entries.get(id)?.result?.receipt ?? this.confirmed.get(id);
  }
  async lookup(params: Lookup) {
    const c = this.transport(),
      token = Symbol();
    const original = this.entries.get(identity(params));
    this.lookups.set(token, params);
    try {
      const receipt = await c.rpc("session-v2/sessions/getInputReceipt", params);
      check(
        this.lookups.has(token) &&
          (!original?.local || original === this.entries.get(identity(params))) &&
          identity(receipt) === identity(params),
        "Stale input receipt",
      );
      this.confirm(receipt);
      const e = this.entries.get(identity(params));
      return e && !(e.local && e.status === "accepted")
        ? this.record(e, { receipt }).receipt
        : receipt;
    } catch (err) {
      if (this.lookups.has(token) && code(err) === -32010) this.revoke(params.sessionId);
      throw err;
    } finally {
      this.lookups.delete(token);
    }
  }

  /** `resend` is a person sending the same mobile input again after a missing
   * receipt. The Host still admits one input per key, so a late original and
   * this one cannot both run. */
  async submit(
    request: SessionInput,
    delivered: () => boolean,
    previouslyPosted: boolean,
    resend = false,
  ): Promise<Submit> {
    const c = this.transport(),
      gen = this.generation;
    check(
      request.hostId === c.hostId && c.has("session-v2/sessions/submitInput"),
      "Input unavailable",
    );
    check(!resend || mobileKey(request), "Input identity conflict");
    const k = identity(request);
    let entry = this.entries.get(k);
    if (entry) {
      check(!entry.local, "Input belongs to another sender");
      check(
        canonical(request) === canonical(entry.request) ||
          (resend &&
            !entry.flight &&
            mobileKey(entry.request) &&
            mobileIntent(request.input) === mobileIntent(entry.request.input)),
        "Input identity conflict",
      );
      if (entry.flight) return entry.flight;
      if (entry.result && (entry.status === "accepted" || entry.status === "rejected"))
        return entry.result;
    }
    const confirmed = this.confirmed.get(k);
    if (confirmed) return { receipt: confirmed };
    const retry = this.retries.take(request);
    // A restored mobile key carries no outcome. Reconstruct the uncertain
    // entry before lookup so that history arriving during the read wins.
    if (!entry && (previouslyPosted || retry)) {
      // Without the original here, a resend cannot be shown to be the same input.
      check(retry, "Input awaits confirmation");
      this.reserve(request);
      entry = { request: JSON.parse(JSON.stringify(request)), status: "unknown" };
      this.entries.set(k, entry);
    }
    const fresh = !entry;
    if (entry) {
      const receipt = await this.lookup(key(request));
      check(gen === this.generation && entry === this.entries.get(k));
      if (receipt.status !== "missing" || entry.seen) return { receipt };
      // Missing alone never authorizes a replay. A manual queue retry
      // consumes its claim once, after checking both history and receipt.
      if (requiresClaim(request) && (delivered() || !(retry?.() || resend)))
        return { receipt: { ...key(request), status: "unknown" } };
      if (entry.flight) return entry.flight;
      if (resend) {
        // The Host never saw the original, so the current permission and uploads apply.
        entry.request = JSON.parse(JSON.stringify(request));
        entry.result = undefined;
      }
    } else {
      if (delivered()) return { receipt: await this.lookup(key(request)) };
      this.reserve(request);
      entry = { request: JSON.parse(JSON.stringify(request)), status: "sending" };
      this.entries.set(k, entry);
    }
    const e = entry;
    const attempt = (e.attempt = Symbol());
    const valid = () => gen === this.generation && this.entries.get(k) === e;
    e.status = "sending";
    e.flight = c
      .rpc("session-v2/sessions/submitInput", e.request)
      .then((result) => {
        check(valid());
        return this.record(e, result);
      })
      .catch(async (err) => {
        // Invalid parameters are normally refused before anything is registered.
        // Only the Host's own record proves it for this input.
        if (fresh && valid() && code(err) === -32602 && err.delivery !== "not_sent") {
          const receipt = await this.lookup(key(request)).catch(() => undefined);
          if (receipt?.status === "missing") Object.assign(err, { delivery: "not_sent" });
        }
        // Delivery describes this call, not a previous uncertain send of
        // the same operation. A disconnect can precede local post failure.
        const current = valid();
        const unsent =
          err && typeof err === "object" && "delivery" in err && err.delivery === "not_sent";
        if (
          fresh &&
          unsent &&
          this.entries.get(k) === e &&
          e.attempt === attempt &&
          !e.seen &&
          (!e.result || e.result.receipt.status === "missing")
        ) {
          this.entries.delete(k);
          this.changed();
        } else if (valid() && e.status === "sending") {
          e.status = "unknown";
          this.changed();
        }
        // Refused access closes the Session, not the outcome of this input.
        if (current && code(err) === -32010) this.revoke(request.sessionId);
        throw err;
      })
      .finally(() => {
        if (valid()) e.flight = undefined;
      });
    this.changed();
    return e.flight;
  }
  async reconcile(suspended?: ReadonlySet<string>) {
    const jobs: Promise<unknown>[] = [];
    for (const e of this.entries.values())
      if (!suspended?.has(e.request.sessionId) && e.status === "unknown" &&
          !e.flight && !e.seen && e.local !== "withoutReceipt")
        jobs.push(this.lookup(key(e.request)));
    await Promise.allSettled(jobs);
  }
}
