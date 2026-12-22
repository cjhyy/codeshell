import type {
  SessionInput,
  SessionInputKey,
  SessionInputReceipt,
  SessionItem,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { check, code, type Connection } from "./protocol.js";
import type { QueueAction, QueueSnapshot } from "./queue.js";

type Submit = SessionV3Result<"session-v2/sessions/submitInput">;
type Lookup = SessionV3Params<"session-v2/sessions/getInputReceipt">;
type Entry = {
  request: SessionInput;
  status: SessionInputReceipt["status"] | "sending" | "unsent";
  local?: "staged" | "posted" | "withoutReceipt";
  result?: Submit;
  flight?: Promise<Submit>;
  seen?: string;
  attempt?: symbol;
  queueRetry?: { id: string; token?: string };
};
const key = ({ hostId, projectId, sessionId, inputId, operationId }: SessionInputKey) => ({
  hostId,
  projectId,
  sessionId,
  inputId,
  operationId,
});
const identity = (input: SessionInputKey) => JSON.stringify(key(input));
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export type OptimisticInput = {
  clientMessageId: string;
  input: SessionInput["input"];
  status: Entry["status"];
  turnId?: string;
};

/** Keep uncertain sends distinct from unsent input. No timer ever submits a command. */
export class Inputs {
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
    this.lookups.clear();
    for (const e of this.entries.values()) {
      if (e.status === "sending") e.status = e.local === "staged" ? "unsent" : "unknown";
      e.flight = undefined;
      e.queueRetry = undefined;
    }
  }
  clear(id?: string) {
    for (const [k, e] of this.entries)
      if (id === undefined || e.request.sessionId === id) this.entries.delete(k);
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

  // Some transports own admission and the actual send (e.g. a native
  // creation command). Keep their display and receipt state here too,
  // without ever issuing a submit RPC on their behalf.
  stage(request: SessionInput) {
    const k = identity(request);
    const prior = this.entries.get(k);
    check(!this.confirmed.has(k), "Input already accepted");
    if (prior) {
      check(
        this.retry(request) && canonical(prior.request.input) === canonical(request.input),
        "Input identity conflict",
      );
    } else this.reserve(request);
    const entry: Entry = {
      request: JSON.parse(JSON.stringify(request)),
      local: "staged",
      status: "sending",
    };
    this.entries.set(k, entry);
    const current = () => this.entries.get(k) === entry && !entry.seen;
    const finish = (status: "unsent" | "unknown" | "accepted") => {
      if (!current() || entry.status === "accepted" || entry.status === "rejected") return;
      entry.status = status;
      this.changed();
    };
    const verify = () => check(current() && entry.status === "sending" && entry.local === "staged");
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
      unsent: () => finish("unsent"),
      accepted: () => finish("accepted"),
      unknown: () => {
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

  private record(e: Entry, reply: Submit) {
    const { receipt } = reply;
    check(identity(receipt) === identity(e.request), "Input receipt mismatch");
    if (e.status !== "accepted" && e.status !== "rejected") {
      this.confirm(receipt);
      e.status = (e.local || e.request.channel === "session" || e.request.channel === "work") && receipt.status === "missing"
        ? "unknown" : receipt.status;
      e.result = reply;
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
  // A retry click alone cannot authorize a send. Match the Host's retry
  // response and the subsequent claim for that exact, previously unknown input.
  observeQueue(action: QueueAction, result: QueueSnapshot) {
    if (action.kind !== "retry" && action.kind !== "claim" && action.kind !== "resolve") return;
    const item = result.items.find(i => i.mine && i.id === action.id);
    for (const e of this.entries.values()) {
      const r = e.request;
      if (r.channel !== "work" || r.hostId !== result.hostId || r.sessionId !== result.sessionId) continue;
      if (action.kind === "resolve") {
        if (e.queueRetry?.token === action.token) e.queueRetry = undefined;
        continue;
      }
      if (item?.inputId !== r.inputId || e.local || e.seen || e.flight || e.status !== "unknown") continue;
      if (action.kind === "retry" && item.status === "queued") e.queueRetry = { id: item.id };
      if (action.kind === "claim" && action.mode === "send" && item.status === "unconfirmed" &&
          e.queueRetry?.id === item.id) e.queueRetry.token = result.token;
    }
  }

  async submit(request: SessionInput, delivered: boolean): Promise<Submit> {
    const c = this.transport(),
      gen = this.generation;
    check(
      request.hostId === c.hostId && c.has("session-v2/sessions/submitInput"),
      "Input unavailable",
    );
    const k = identity(request);
    let entry = this.entries.get(k);
    const fresh = !entry;
    if (entry) {
      check(!entry.local, "Input belongs to another sender");
      check(canonical(request) === canonical(entry.request), "Input identity conflict");
      if (entry.flight) return entry.flight;
      if (entry.result && (entry.status === "accepted" || entry.status === "rejected"))
        return entry.result;
      const retry = entry.queueRetry?.token;
      const receipt = await this.lookup(key(request));
      check(gen === this.generation && entry === this.entries.get(k));
      if (receipt.status !== "missing" || entry.seen) return { receipt };
      // Missing alone never authorizes a replay. A manual queue retry
      // consumes its claim once, after checking both history and receipt.
      if (request.channel === "session" || request.channel === "work") {
        if (delivered || !retry || retry !== entry.queueRetry?.token)
          return { receipt: { ...key(request), status: "unknown" } };
        entry.queueRetry = undefined;
      }
      if (entry.flight) return entry.flight;
    } else {
      const confirmed = this.confirmed.get(k);
      if (confirmed) return { receipt: confirmed };
      if (delivered) return { receipt: await this.lookup(key(request)) };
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
      .catch((err) => {
        // Delivery describes this call, not a previous uncertain send of
        // the same operation. A disconnect can precede local post failure.
        const unsent =
          err && typeof err === "object" && "delivery" in err && err.delivery === "not_sent";
        if (valid() && code(err) === -32010) this.revoke(request.sessionId);
        else if (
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
