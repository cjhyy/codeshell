// The local demo runs without a worker. Use the real fold and protocol validators.
import {
  sessionV3,
  sessionHistoryReadMethods,
  sessionHostInitialize,
  unassignedSessionProject,
  type SessionInputReceipt,
} from "@cjhyy/code-shell-core/session-v2";
import {
  createFoldSnapshot,
  createFoldState,
  applyFoldOps,
  foldEvent,
  listTurns,
  summarizeTurn,
  type FoldEvent,
} from "../../../packages/core/src/session/item-fold/index.ts";
import type { RemoteHostManagerOptions } from "@cjhyy/code-shell-server/mobile-remote";

export interface DemoSession {
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  events: FoldEvent[];
  running?: { stop(): void };
  surface?: "room" | "mimi";
  provider?: "codex" | "claude-code";
  model?: string;
}
const hostId = "9ac69522-6502-450e-bd71-eac4fa803608";
export function addEvent(session: DemoSession, event: FoldEvent) {
  session.events.push(event);
  session.updatedAt = Date.now();
}
function project(s: DemoSession) {
  const state = createFoldState(s.id),
    snapshot = createFoldSnapshot();
  let turn = 0,
    ordinal = 0,
    reply = "";
  for (const event of s.events) {
    if (event.type === "session_user_message") turn++;
    if (event.type === "stream_request_start") reply = "";
    if (event.type === "text_delta") reply += event.text;
    const frame = {
      ...event,
      runId: "run-" + turn,
      ...(event.type === "turn_complete" && reply && { text: reply }),
    } as FoldEvent;
    applyFoldOps(snapshot, foldEvent(state, { event: frame, ordinal: ++ordinal }));
  }
  return { snapshot, turns: listTurns(snapshot) };
}
export function demoReader(
  sessions: Map<string, DemoSession>,
  projects: { path: string; id: string; name: string }[],
  run: (s: DemoSession, text: string, images: number) => Promise<void>,
  pending: (id: string) => number,
): NonNullable<RemoteHostManagerOptions["sessionRead"]> {
  const receipts = new Map<string, SessionInputReceipt>();
  const row = (s: DemoSession) => ({
    hostId,
    sessionId: s.id,
    projectId: projects.find((p) => p.path === s.cwd)?.id ?? unassignedSessionProject,
    kind: "work",
    title: s.title,
    titleSource: "custom",
    createdAt: 1,
    lastActivityAt: s.updatedAt,
    source: {
      runtime: s.provider ?? "native",
      origin: s.surface === "room" ? "cli-room" : "desktop",
    },
    ...(s.surface === "room" && { link: "observing" }),
    settings: {},
    effective: { model: s.model ?? "dev-model" },
    runState: s.running ? "running" : "idle",
    pendingQuestions: 0,
    pendingApprovals: pending(s.id),
    ...(s.cwd && { workspace: { kind: "main", root: s.cwd } }),
  });
  return {
    hostId: async () => hostId,
    async read({ method, params, deviceId }) {
      if (method === "initialize")
        return {
          result: sessionHostInitialize(
            3,
            hostId,
            { ordinaryInput: true, inputReceipts: true },
            sessionHistoryReadMethods,
            { push: false },
          ),
        };
      const fail = { error: { code: -32010, message: "Session unavailable" } };
      if (!(method in sessionV3)) return fail;
      const schema = sessionV3[method as keyof typeof sessionV3];
      const ok = (value: unknown) => ({ result: schema.result.parse(value) });
      const p = schema.params.parse(params) as Record<string, unknown>;
      if (method === "session-v2/projects/list")
        return ok({
          hostId,
          projects: [
            ...projects.map(({ id, name }) => ({ projectId: id, name })),
            { projectId: unassignedSessionProject, name: "无项目" },
          ],
        });
      if (method === "session-v2/sessions/list")
        return ok({
          hostId,
          projectId: p.projectId,
          directoryVersion: Date.now(),
          sessions: [...sessions.values()]
            .filter((s) => !s.surface)
            .map(row)
            .filter((r) => r.projectId === p.projectId)
            .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
        });
      const s = sessions.get(String(p.sessionId));
      if (!s) return fail;
      const key = JSON.stringify([deviceId, s.id, p.inputId, p.operationId]);
      if (method === "session-v2/sessions/getInputReceipt")
        return ok(receipts.get(key) ?? { ...p, status: "missing" });
      if (method === "session-v2/sessions/submitInput") {
        const { input, channel, ...identity } = sessionV3[method].params.parse(params);
        if (s.surface || identity.projectId !== row(s).projectId || channel !== "mobile")
          return fail;
        if (receipts.has(key)) return ok({ receipt: receipts.get(key) });
        if (s.running) return { error: { code: -32012, message: "Busy" } };
        const text = input.text;
        if (s.title === "新对话") s.title = text.slice(0, 20);
        addEvent(s, { type: "session_user_message", text, clientMessageId: identity.inputId });
        const receipt = {
          ...identity,
          status: "accepted" as const,
          turnId: "run-" + s.events.filter((e) => e.type === "session_user_message").length,
        };
        receipts.set(key, receipt);
        void run(s, text, input.attachments?.length ?? 0);
        return ok({ receipt });
      }
      const { turns, snapshot } = project(s);
      const items = turns.filter((t) => !p.turnId || t.turnId === p.turnId).flatMap((t) => t.items);
      const watermark = s.events.length;
      const summary = turns
        .map((t) => ({ ...t, itemsView: "summary", items: summarizeTurn(snapshot, t.turnId) }))
        .reverse();
      switch (method) {
        case "session-v2/sessions/open": {
          // The client probes the latest turn without loading its items after a write.
          const { initialTurnsPage } = sessionV3[method].params.parse(params);
          const page = summary.slice(0, initialTurnsPage?.limit ?? summary.length);
          return ok({
            session: row(s),
            incarnation: s.id,
            watermark,
            pending: { questions: [], approvals: [] },
            turns:
              initialTurnsPage?.itemsView === "notLoaded"
                ? page.map(({ items: _, ...turn }) => ({ ...turn, itemsView: "notLoaded" }))
                : page,
          });
        }
        case "session-v2/turns/list":
          return ok({ data: summary });
        case "session-v2/sessions/changes": {
          const since = Number(p.since);
          return ok({
            reset: false,
            turns: turns.filter((t) => t.updatedOrdinal > since).map(({ items: _, ...t }) => t),
            items: items.filter((i) => i.updatedOrdinal > since),
            removed: [],
            more: false,
            next: watermark,
          });
        }
        case "session-v2/items/list":
          return ok({ data: items });
        case "session-v2/items/read": {
          const ids = p.itemIds as string[];
          const data = items.filter((i) => ids.includes(i.itemId));
          return ok({ data, missing: ids.filter((id) => !data.some((i) => i.itemId === id)) });
        }
        default:
          return fail;
      }
    },
  };
}
