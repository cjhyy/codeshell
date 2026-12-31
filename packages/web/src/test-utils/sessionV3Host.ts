import {
  mobilePrepareInputAttachments,
  sessionAccessRevoked,
  sessionHistoryReadMethods,
  sessionHostInitialize,
} from "@cjhyy/code-shell-core/session-v2";

/**
 * A synthetic Session v3 Host behind one fake phone socket. It answers the
 * `session.v2.read` frames the phone sends, in order. A method whose answer
 * returns `undefined` stays pending until the test replies to it itself.
 */
export const v3HostId = "00000000-0000-4000-8000-000000000001";
export const v3ProjectId = "fixture-project";

export type V3Frame = {
  type: "session.v2.read";
  requestId: string;
  method: string;
  params: any;
};
export type V3Payload = { result: unknown } | { error: { code: number; message: string } };
export type V3Answer = (params: any, frame: V3Frame) => V3Payload | undefined;
type Socket = { sent: string[]; message(payload: unknown): void };

export type V3RowOptions = {
  projectId?: string;
  root?: string;
  title?: string;
  lastActivityAt?: number;
  runtime?: "native" | "codex" | "claude-code" | "acp";
  origin?: "desktop" | "mobile" | "automation" | "cli-room";
  runState?: "idle" | "running";
  settings?: Record<string, unknown>;
  effective?: Record<string, unknown>;
  pendingApprovals?: number;
  pendingQuestions?: number;
};

export function v3Row(sessionId: string, options: V3RowOptions = {}) {
  return {
    hostId: v3HostId,
    projectId: options.projectId ?? v3ProjectId,
    sessionId,
    kind: "work",
    source: { runtime: options.runtime ?? "native", origin: options.origin ?? "desktop" },
    title: options.title ?? sessionId,
    titleSource: "custom",
    createdAt: 1,
    lastActivityAt: options.lastActivityAt ?? 10,
    runState: options.runState ?? "idle",
    settings: options.settings ?? {},
    effective: options.effective ?? {},
    ...(options.root && { workspace: { root: options.root, kind: "main" } }),
    pendingQuestions: options.pendingQuestions ?? 0,
    pendingApprovals: options.pendingApprovals ?? 0,
  };
}

export const v3Error = (code: number, message = "refused") => ({ error: { code, message } });
export const v3Revoked = () => v3Error(sessionAccessRevoked, "Session access revoked");

export class V3Host {
  readonly answered = new Set<string>();
  projects: { projectId: string; name: string }[] = [{ projectId: v3ProjectId, name: "Fixture" }];
  rows: ReturnType<typeof v3Row>[] = [];
  directoryVersion = 1;
  answers: Record<string, V3Answer>;

  constructor(
    public ws: Socket,
    readonly push = false,
  ) {
    const ok = (result: unknown) => () => ({ result });
    this.answers = {
      initialize: ok(
        sessionHostInitialize(
          3,
          v3HostId,
          { inputReceipts: true, ordinaryInput: true },
          sessionHistoryReadMethods,
          { push },
          push,
        ),
      ),
      "session-v2/projects/list": () => ({ result: { hostId: v3HostId, projects: this.projects } }),
      "session-v2/sessions/list": (params) => ({
        result: {
          hostId: v3HostId,
          projectId: params.projectId,
          directoryVersion: this.directoryVersion,
          sessions: this.rows.filter((row) => row.projectId === params.projectId),
        },
      }),
      "session-v2/sessions/open": (params) => {
        const row = this.rows.find((candidate) => candidate.sessionId === params.sessionId);
        return row ? v3Opened(row) : v3Revoked();
      },
      "session-v2/sessions/changes": ok({
        reset: false,
        turns: [],
        items: [],
        removed: [],
        next: 0,
        more: false,
      }),
      "session-v2/sessions/subscribeDirectory": ok({
        subscriptionId: "directory",
        epoch: "d",
        directoryVersion: 1,
      }),
      "session-v2/sessions/subscribe": ok({ subscriptionId: "body", epoch: "b", watermark: 0 }),
      "session-v2/sessions/unsubscribe": ok({}),
      "session-v2/sessions/unsubscribeDirectory": ok({}),
      "session-v2/sessions/updateSettings": ({ sessionId, model }) => {
        const row = this.rows.find((candidate) => candidate.sessionId === sessionId);
        if (!row) return v3Revoked();
        const settings = { ...row.settings, model };
        const effective = { ...row.effective, model };
        this.rows = this.rows.map((entry) =>
          entry === row ? { ...row, settings, effective } : entry,
        );
        return { result: { settings, effective, directoryVersion: ++this.directoryVersion } };
      },
      "session-v2/sessions/submitInput": (params) => ({
        result: { receipt: { ...V3Host.scope(params), status: "accepted", turnId: "turn" } },
      }),
      "session-v2/sessions/getInputReceipt": (params) => ({
        result: { ...params, status: "accepted", turnId: "turn" },
      }),
      [mobilePrepareInputAttachments]: (params) => ({
        result: params.uploads.map((upload: { clientId: string }, index: number) => ({
          clientId: upload.clientId,
          uploadId: String(index).repeat(32),
          putUrl: "/api/mobile/uploads/" + String(index).repeat(32),
          expiresAt: Date.now() + 60_000,
        })),
      }),
    };
  }

  /** The receipt scope of a submitInput request. */
  static scope(params: any) {
    const { input: _input, channel: _channel, ...scope } = params;
    return scope;
  }

  reads(method?: string): V3Frame[] {
    return this.ws.sent
      .map((line) => JSON.parse(line))
      .filter(
        (event) => event.type === "session.v2.read" && (method === undefined || event.method === method),
      );
  }

  pending(method?: string): V3Frame[] {
    return this.reads(method).filter((frame) => !this.answered.has(frame.requestId));
  }

  reply(frame: V3Frame, payload: V3Payload) {
    this.answered.add(frame.requestId);
    this.ws.message({ type: "session.v2.reply", requestId: frame.requestId, ...payload });
  }

  notify(method: string, params: unknown) {
    this.ws.message({ type: "session.v2.notification", method, params });
  }

  /** Answer every pending read whose answer is known; true if any was answered. */
  answer(): boolean {
    let any = false;
    for (const frame of this.pending()) {
      const payload = this.answers[frame.method]?.(frame.params, frame);
      if (!payload) continue;
      this.reply(frame, payload);
      any = true;
    }
    return any;
  }

  /** Answer until the phone stops asking for known reads. */
  async drain(settle: () => Promise<void>, rounds = 12) {
    for (let round = 0; round < rounds; round++) {
      await settle();
      if (!this.answer()) {
        await settle();
        if (!this.answer()) return;
      }
    }
  }
}

/** The `sessions/open` reply for one directory row. */
export const v3Opened = (row: ReturnType<typeof v3Row>) => ({
  result: {
    session: row,
    incarnation: "fixture",
    turns: [],
    watermark: 0,
    pending: { questions: [], approvals: [] },
  },
});
