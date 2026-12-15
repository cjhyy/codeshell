import {
  sessionAccessRevoked,
  sessionUpgradeRequired,
  sessionV2,
  type SessionOutputPage,
  type SessionInput,
  type SessionInputKey,
  type SessionInputReceipt,
  type SessionV2Method,
  type SessionV2Params,
  type SessionV2Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { OutputJournalPage } from "@cjhyy/code-shell-core/internal";

export type SessionV2Request = (
  method: SessionV2Method,
  params: Record<string, unknown>,
) => Promise<unknown>;
type Scope = Pick<SessionOutputPage, "hostId" | "projectId" | "sessionId">;
type Cursor = Extract<SessionOutputPage["journal"], { status: "ok" }>;
type Initialize = SessionV2Result<"initialize">;
export type SessionOutputRequest = SessionV2Params<"session-v2/sessions/readOutput">;
export type RecoveredHubInput = {
  inputId: string;
  turnId: string;
  text: string;
  display?: Record<string, unknown>;
  attachments: Array<{ name: string; mime: string; size: number; path: string }>;
};
export type HubInputRecovery =
  | { kind: "inputs"; items: RecoveredHubInput[]; partial?: true }
  | { kind: "empty" | "pending" | "rejected" | "unavailable" };
export type HubHistoryPrefix = {
  anchor: string;
  complete: boolean;
  items: RecoveredHubInput[];
};
export type FramedOutputPage = {
  projection: SessionOutputPage;
  page: OutputJournalPage;
  inputRecovery?: HubInputRecovery;
  historyPrefix?: HubHistoryPrefix;
};

const MAX_SESSIONS = 32;
const MAX_ITEMS = 256;
const MAX_TURNS = 128;
const MAX_READS = 128;

interface Output {
  scope: Scope;
  confirmed: boolean;
  state: SessionOutputPage["state"];
  journal: SessionOutputPage["journal"];
  cursor?: Cursor;
  hasEarlier: boolean;
  items: Map<string, SessionOutputPage["items"][number]>;
  turns: Map<string, SessionOutputPage["turns"][number]>;
}

interface ReadScope {
  sessionId?: string;
  projectId?: string;
}
interface PendingRead {
  scope: ReadScope;
  current: boolean;
}
interface Connection {
  request: SessionV2Request;
  expectedHostId?: string;
  initialized?: Initialize;
  initializing?: Promise<Initialize>;
  reads: Set<PendingRead>;
}

function scopeKey({ hostId, projectId, sessionId }: Scope) {
  return JSON.stringify([hostId, projectId, sessionId]);
}

function matchesScope(value: Scope, expected: Scope) {
  return (
    value?.hostId === expected.hostId &&
    value.projectId === expected.projectId &&
    value.sessionId === expected.sessionId
  );
}

function validInputRecovery(recovery: HubInputRecovery, sessionId: string): boolean {
  if (!recovery || typeof recovery !== "object") return false;
  if (recovery.kind !== "inputs")
    return ["empty", "pending", "rejected", "unavailable"].includes(recovery.kind);
  return (recovery.partial === undefined || recovery.partial === true) &&
    Array.isArray(recovery.items) && recovery.items.length > 0 &&
    validRecoveredInputs(recovery.items, sessionId);
}

function validRecoveredInputs(items: RecoveredHubInput[], sessionId: string): boolean {
  const prefix = `.code-shell/attachments/${sessionId}/`;
  const encoder = new TextEncoder();
  let remainingBytes = 2 * 1024 * 1024;
  return Array.isArray(items) && items.length <= 64 &&
    items.every((item) => item && typeof item.inputId === "string" &&
      item.inputId.length > 0 && item.inputId.length <= 256 &&
      typeof item.turnId === "string" && item.turnId.length > 0 && item.turnId.length <= 256 &&
      typeof item.text === "string" &&
      (item.display === undefined || (item.display && typeof item.display === "object" && !Array.isArray(item.display))) &&
      Array.isArray(item.attachments) && item.attachments.length <= 12 &&
      item.attachments.every((file) => file && typeof file.name === "string" && file.name.length <= 512 &&
        typeof file.mime === "string" && file.mime.length <= 128 &&
        Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= 20 * 1024 * 1024 &&
        typeof file.path === "string" && file.path.startsWith(prefix) &&
        /^[0-9a-f]{16}-[^/\\:\x00-\x1f\x7f]+$/u.test(file.path.slice(prefix.length)))) &&
    new Set(items.map(({ inputId }) => inputId)).size === items.length &&
    new Set(items.map(({ turnId }) => turnId)).size === items.length &&
    items.every((item) => {
      // Host accounts for each JSON object without the array delimiters.
      remainingBytes -= encoder.encode(JSON.stringify(item)).byteLength;
      return remainingBytes >= 0;
    });
}

function trim<K, V>(values: Map<K, V>, limit: number) {
  while (values.size > limit) values.delete(values.keys().next().value!);
}

// All values are schema-validated JSON. The React Native runtime may lack structuredClone.
function copyJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

/** A local transport loss, distinct from an error returned by the Host. */
export class SessionHostConnectionError extends Error {}

/** One reader can retain committed progress across replacement connections.
 * The transport must be bound to its authenticated Host before attach. */
export class SessionV2Reader {
  private connection?: Connection;
  private readonly sessions = new Map<string, Output>();
  private hostId?: string;

  constructor(
    private readonly inputReceipts = false,
    private readonly ordinaryInput = false,
  ) {}

  attach(request: SessionV2Request | undefined, expectedHostId?: string) {
    this.connection = request ? { request, expectedHostId, reads: new Set() } : undefined;
    for (const output of this.sessions.values()) output.confirmed = false;
    if (expectedHostId && this.hostId !== expectedHostId) this.sessions.clear();
  }

  revoke(sessionId?: string) {
    this.invalidate((scope) => sessionId === undefined || scope.sessionId === sessionId);
  }

  private invalidate(matches: (scope: ReadScope) => boolean) {
    for (const read of this.connection?.reads ?? []) {
      if (matches(read.scope)) read.current = false;
    }
    for (const [key, value] of this.sessions) {
      if (matches(value.scope)) this.sessions.delete(key);
    }
  }

  async initialize(): Promise<Initialize> {
    const connection = this.current();
    if (connection.initialized) return connection.initialized;
    const hello = { sessionVersions: [2] };
    connection.initializing ??= (
      this.ordinaryInput
        ? this.exchange(connection, "initialize", { ...hello, inputReceipts: true, ordinaryInput: true })
        : this.inputReceipts
        ? this.exchange(connection, "initialize", { ...hello, inputReceipts: true }).catch(
            (error) => {
              // A read-only v2 Host uses a strict hello with only sessionVersions.
              if (errorCode(error) !== -32602) throw error;
              return this.exchange(connection, "initialize", hello);
            },
          )
        : this.exchange(connection, "initialize", hello)
    )
      .then((answer) => {
        this.assertCurrent(connection);
        if (connection.expectedHostId !== undefined && connection.expectedHostId !== answer.hostId)
          throw Object.assign(new Error("Connected Host does not match the authenticated Host."), {
            code: sessionAccessRevoked,
          });
        if (this.hostId !== answer.hostId) this.sessions.clear();
        this.hostId = answer.hostId;
        return (connection.initialized = answer);
      })
      .catch((error) => {
        if (connection === this.connection) this.revoke();
        throw error;
      })
      .finally(() => {
        connection.initializing = undefined;
      });
    return connection.initializing;
  }

  resolveSession(hostId: string, sessionId: string, allowFresh = false) {
    return this.read(
      "session-v2/resolve",
      { hostId, sessionId, ...(allowFresh ? { allowFresh: true as const } : {}) },
      (result) => result,
    );
  }

  submitInput(input: SessionInput) {
    return this.read("session-v2/sessions/submitInput", input, (result) => {
      this.checkReceipt(input, result.receipt);
      return result;
    });
  }

  getInputReceipt(key: SessionV2Params<"session-v2/sessions/getInputReceipt">) {
    return this.read("session-v2/sessions/getInputReceipt", key, (result) =>
      this.checkReceipt(key, result),
    );
  }

  private checkReceipt(key: SessionInputKey, receipt: SessionInputReceipt) {
    if (
      !matchesScope(receipt, key) ||
      receipt.operationId !== key.operationId ||
      receipt.inputId !== key.inputId
    )
      throw this.invalidReply("Session input receipt identity mismatch");
    return receipt;
  }

  listProjects(hostId: string) {
    return this.read("session-v2/projects/list", { hostId }, (result) => {
      if (result.hostId !== hostId) throw this.invalidReply("Session protocol Host mismatch");
      const projects = new Set(result.projects.map(({ projectId }) => projectId));
      if (projects.size !== result.projects.length) throw this.invalidReply("Duplicate project");
      this.invalidate(({ projectId }) => projectId !== undefined && !projects.has(projectId));
      return result;
    });
  }

  listSessions(params: SessionV2Params<"session-v2/sessions/list">) {
    return this.read("session-v2/sessions/list", params, (result) => {
      if (
        result.hostId !== params.hostId ||
        result.projectId !== params.projectId ||
        (result.next !== undefined && result.next === params.after) ||
        result.sessions.some(
          (row, index) =>
            row.hostId !== params.hostId ||
            row.projectId !== params.projectId ||
            (index > 0 && result.sessions[index - 1].sessionId >= row.sessionId),
        )
      )
        throw this.invalidReply("Session protocol project mismatch");
      return result;
    });
  }

  readItem(params: SessionV2Params<"session-v2/sessions/readItem">) {
    return this.read("session-v2/sessions/readItem", params, (result) => {
      if (
        !matchesScope(result, params) ||
        result.itemId !== params.itemId ||
        (result.status !== "ok" && (result.text !== undefined || result.truncated !== undefined))
      )
        throw this.invalidReply("Session protocol Item mismatch");
      return result;
    });
  }

  readOutput(params: SessionV2Params<"session-v2/sessions/readOutput">) {
    if (params.history?.before) return this.fetchOutput(params, (result) => result);
    const key = scopeKey(params);
    const prior = params.history ? undefined : this.sessions.get(key)?.cursor;
    // Finish the committed prefix before opening a newer one.
    const after = params.after ?? prior?.next;
    const through =
      params.through ??
      (params.after === undefined && !prior?.complete ? prior?.through : undefined);
    return this.fetchOutput({ ...params, after, through }, (result) => {
      this.apply(key, copyJson(result), after);
      return result;
    });
  }

  /** Browsing older pages cannot change the live projection or its resume cursor. */
  readHistory(scope: Scope, before: string) {
    return this.fetchOutput({ ...scope, history: { before } }, (result) => result);
  }

  /** Hub can deliver the verified frames alongside the preview projection.
   * Both use the same authorization, page boundaries and reader generation. */
  readFramedOutput(
    params: SessionOutputRequest,
    request: (params: SessionOutputRequest) => Promise<FramedOutputPage>,
  ) {
    const key = scopeKey(params);
    let page: OutputJournalPage;
    let inputRecovery: HubInputRecovery | undefined;
    let historyPrefix: HubHistoryPrefix | undefined;
    const continuation = params.after || params.through || params.history?.before;
    return this.fetchOutput(params, (projection) => {
      const { journal } = projection;
      if (!page || page.version !== 1 || !Array.isArray(page.frames) ||
          page.frames.length > (params.limit ?? 64) ||
          (journal.status === "ok"
            ? page.status !== "ok" || page.from !== journal.from || page.through !== journal.through ||
              page.next !== journal.next || page.complete !== journal.complete ||
              page.earlier !== journal.earlier || (page.historicalGap === true) !== journal.historicalGap
            : page.status === "ok" || page.frames.length !== 0))
        throw this.invalidReply("Invalid Hub output frames");
      if (inputRecovery !== undefined &&
          (journal.status !== "unavailable" || continuation ||
            !validInputRecovery(inputRecovery, params.sessionId)))
        throw this.invalidReply("Invalid Hub input recovery");
      if (historyPrefix !== undefined &&
          (journal.status !== "ok" || continuation || !historyPrefix ||
            typeof page.legacyBaseThroughEventId !== "string" || !page.legacyBaseThroughEventId ||
            page.legacyBaseThroughEventId.length > 512 ||
            historyPrefix.anchor !== page.legacyBaseThroughEventId ||
            typeof historyPrefix.complete !== "boolean" ||
            !validRecoveredInputs(historyPrefix.items, params.sessionId)))
        throw this.invalidReply("Invalid Hub history prefix");
      if (!params.history?.before) {
        if (params.history && journal.status === "ok") this.sessions.delete(key);
        this.apply(key, copyJson(projection), params.after);
      }
      return { projection, page, inputRecovery, historyPrefix };
    }, async (_method, position) => {
      const response = await request(position as SessionOutputRequest);
      page = response?.page;
      inputRecovery = response?.inputRecovery;
      historyPrefix = response?.historyPrefix;
      return response?.projection;
    });
  }

  private fetchOutput<R>(
    params: SessionV2Params<"session-v2/sessions/readOutput">,
    use: (result: SessionOutputPage) => R,
    request?: SessionV2Request,
  ) {
    return this.read("session-v2/sessions/readOutput", params, (result) => {
      const { items, turns, journal } = result;
      if (
        !matchesScope(result, params) ||
        items.some(
          (item, index) =>
            !matchesScope(item.detail, params) ||
            item.detail.itemId !== item.itemId ||
            (index > 0 && items[index - 1].sequence >= item.sequence),
        ) ||
        new Set(items.map(({ itemId }) => itemId)).size !== items.length ||
        (journal.status !== "ok" && (items.length > 0 || turns.length > 0)) ||
        items.length > (params.limit ?? 64) ||
        turns.length > (params.limit ?? 64)
      )
        throw this.invalidReply("Session protocol output scope mismatch");
      const ending = params.history?.before ?? params.through;
      if (
        journal.status === "ok" &&
        ((params.after !== undefined && params.after !== journal.from) ||
          (ending !== undefined && ending !== journal.through) ||
          journal.complete !== (journal.next === journal.through) ||
          (!journal.complete && journal.next === journal.from) ||
          (params.history
            ? !journal.complete ||
              typeof journal.earlier !== "boolean" ||
              (journal.earlier && journal.from === journal.through)
            : journal.earlier !== undefined))
      )
        throw this.invalidReply("Invalid session journal page boundaries");
      return use(result);
    }, request);
  }

  /** Last committed journal position, even while awaiting reauthorization. */
  checkpoint(scope: Scope) {
    return this.sessions.get(scopeKey(scope))?.cursor?.next;
  }

  output(scope: Scope) {
    const current = this.connection?.initialized;
    const output =
      current?.hostId === scope.hostId ? this.sessions.get(scopeKey(scope)) : undefined;
    if (!output?.confirmed) return undefined;
    return copyJson({
      state: output.state,
      journal: output.journal,
      cursor: output.cursor?.next,
      historyBefore: output.hasEarlier
        ? (output.items.values().next().value?.detail.after ??
          (output.cursor?.earlier ? output.cursor.from : undefined))
        : undefined,
      items: [...output.items.values()],
      turns: [...output.turns.values()],
    });
  }

  private apply(key: string, page: SessionOutputPage, after?: string) {
    const { journal } = page;
    const output: Output = this.sessions.get(key) ?? {
      scope: { hostId: page.hostId, projectId: page.projectId, sessionId: page.sessionId },
      confirmed: false,
      state: page.state,
      journal,
      hasEarlier: false,
      items: new Map(),
      turns: new Map(),
    };
    // A late or duplicate output page can have useful newer state but can
    // never move committed journal progress back or skip a missing range.
    if (journal.status === "ok") output.confirmed = true;
    if (page.state.stateVersion > output.state.stateVersion) output.state = page.state;
    if (output.cursor && output.cursor.next !== (journal.status === "ok" ? journal.from : after))
      return;
    if (journal.status === "ok") {
      for (const item of page.items) {
        if (!output.items.has(item.itemId)) output.items.set(item.itemId, item);
      }
      for (const turn of page.turns) {
        const previous = output.turns.get(turn.turnId);
        if (!previous || previous.sequence < turn.sequence) {
          output.turns.delete(turn.turnId);
          output.turns.set(turn.turnId, turn);
        }
      }
      output.hasEarlier ||= journal.earlier === true || output.items.size > MAX_ITEMS;
      trim(output.items, MAX_ITEMS);
      trim(output.turns, MAX_TURNS);
      output.cursor = journal;
    }
    output.journal = journal;
    this.sessions.delete(key);
    this.sessions.set(key, output);
    trim(this.sessions, MAX_SESSIONS);
  }

  private current() {
    if (!this.connection) throw new SessionHostConnectionError("Session Host is disconnected");
    return this.connection;
  }

  private assertCurrent(connection: Connection) {
    if (connection !== this.connection)
      throw new SessionHostConnectionError("Session Host connection changed");
  }

  private async exchange<M extends SessionV2Method>(
    connection: Connection,
    method: M,
    params: SessionV2Params<M>,
    request = connection.request,
  ): Promise<SessionV2Result<M>> {
    let result: unknown;
    try {
      result = await request(method, params);
    } catch (error) {
      this.assertCurrent(connection);
      if (errorCode(error) === sessionAccessRevoked) {
        const { projectId } = params as ReadScope;
        this.invalidate((scope) => projectId === undefined || scope.projectId === projectId);
      }
      throw error;
    }
    this.assertCurrent(connection);
    const parsed = sessionV2[method].result.safeParse(result);
    if (!parsed.success) {
      const error = this.invalidReply("Invalid session protocol reply");
      if (method === "initialize") Object.assign(error, { code: sessionUpgradeRequired });
      throw error;
    }
    return parsed.data as SessionV2Result<M>;
  }

  private invalidReply(message: string) {
    this.revoke();
    return new Error(message);
  }

  private async read<M extends Exclude<SessionV2Method, "initialize">, R>(
    method: M,
    params: SessionV2Params<M>,
    use: (result: SessionV2Result<M>) => R,
    request?: SessionV2Request,
  ) {
    const connection = this.current();
    if (connection.reads.size >= MAX_READS) throw new Error("Session Host reader is busy");
    const pending = { scope: params as ReadScope, current: true };
    const assertCurrent = () => {
      this.assertCurrent(connection);
      if (!pending.current) throw new Error("Session Host authority changed");
    };
    connection.reads.add(pending);
    try {
      const hello = await this.initialize();
      assertCurrent();
      if (params.hostId !== hello.hostId) throw new Error("Session protocol Host mismatch");
      const supported =
        method === "session-v2/resolve" ||
        method === "session-v2/sessions/submitInput" ||
        method === "session-v2/sessions/getInputReceipt"
          ? hello.capabilities.inputReceipts === true
          : hello.capabilities.methods.includes(method);
      if (!supported) throw new Error("Session protocol capability unavailable");
      const result = await this.exchange(connection, method, params, request);
      assertCurrent();
      return use(result);
    } finally {
      connection.reads.delete(pending);
    }
  }
}
