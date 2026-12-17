import type {
  SessionInput,
  SessionInputKey,
  SessionInputReceipt,
  SessionItem,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { check, code, type Connection } from "./protocol.js";

type Submit = SessionV3Result<"session-v2/sessions/submitInput">;
type Lookup = SessionV3Params<"session-v2/sessions/getInputReceipt">;
type Entry = {
  request: SessionInput;
  status: SessionInputReceipt["status"] | "sending";
  result?: Submit;
  flight?: Promise<Submit>;
  seen?: string;
  attempt?: symbol;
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
      if (e.status === "sending") e.status = "unknown";
      e.flight = undefined;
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
  observe(id: string, items: SessionItem[]) {
    for (const i of items)
      if (i.type === "userMessage" && i.clientMessageId) {
        for (const e of this.entries.values())
          if (e.request.sessionId === id && e.request.inputId === i.clientMessageId)
            e.seen = i.turnId;
      }
  }
  visible(id: string, items: SessionItem[]): OptimisticInput[] {
    const real = new Set(
      items.flatMap((i) => (i.type === "userMessage" ? [i.clientMessageId] : [])),
    );
    const rows: OptimisticInput[] = [];
    for (const e of this.entries.values()) {
      const { inputId, input, sessionId } = e.request;
      if (sessionId !== id || e.seen || real.has(inputId) || e.status === "rejected") continue;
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
  private record(e: Entry, reply: Submit) {
    const { receipt } = reply;
    check(identity(receipt) === identity(e.request), "Input receipt mismatch");
    if (e.status !== "accepted" && e.status !== "rejected") {
      this.confirm(receipt);
      e.status = receipt.status;
      e.result = reply;
      this.changed();
    }
    return e.result!;
  }
  async lookup(params: Lookup) {
    const c = this.transport(),
      token = Symbol();
    this.lookups.set(token, params);
    try {
      const receipt = await c.rpc("session-v2/sessions/getInputReceipt", params);
      check(
        this.lookups.has(token) && identity(receipt) === identity(params),
        "Stale input receipt",
      );
      this.confirm(receipt);
      const e = this.entries.get(identity(params));
      return e ? this.record(e, { receipt }).receipt : receipt;
    } catch (err) {
      if (this.lookups.has(token) && code(err) === -32010) this.revoke(params.sessionId);
      throw err;
    } finally {
      this.lookups.delete(token);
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
      check(canonical(request) === canonical(entry.request), "Input identity conflict");
      if (entry.flight) return entry.flight;
      if (entry.result && (entry.status === "accepted" || entry.status === "rejected"))
        return entry.result;
      const receipt = await this.lookup(key(request));
      check(gen === this.generation && entry === this.entries.get(k));
      if (receipt.status !== "missing" || entry.seen) return { receipt };
      if (entry.flight) return entry.flight;
    } else {
      const confirmed = this.confirmed.get(k);
      if (confirmed) return { receipt: confirmed };
      if (delivered) return { receipt: await this.lookup(key(request)) };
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
  async reconcile() {
    const jobs: Promise<unknown>[] = [];
    for (const e of this.entries.values())
      if (e.status === "unknown" && !e.flight) jobs.push(this.lookup(key(e.request)));
    await Promise.allSettled(jobs);
  }
}
