// Runs the installed phone entry against a synthetic Host on the phone events.
import { MobileSessionLink } from "@cjhyy/code-shell-web/mobile-session";
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
  sessionV3,
} from "@cjhyy/code-shell-core/session-v2";

const hostId = "00000000-0000-4000-8000-000000000017";
const row = {
  hostId,
  projectId: "p",
  sessionId: "s",
  kind: "work",
  source: { runtime: "native", origin: "mobile" },
  title: "Alpha",
  titleSource: "custom",
  createdAt: 1,
  lastActivityAt: 2,
  runState: "idle",
  settings: { model: "choice" },
  effective: { model: "live" },
  pendingQuestions: 0,
  pendingApprovals: 0,
};
const base = { turnId: "t", ordinalInFrame: 0, status: "completed", source: { channel: "native" } };
const user = {
  ...base,
  itemId: "u",
  ordinal: 1,
  updatedOrdinal: 1,
  type: "userMessage",
  text: { text: "hi" },
};
const done = {
  ...base,
  itemId: "a",
  ordinal: 3,
  updatedOrdinal: 3,
  type: "agentMessage",
  text: { text: "ok" },
  final: true,
};
const tool = {
  ...base,
  itemId: "c",
  ordinal: 2,
  updatedOrdinal: 2,
  type: "commandExecution",
  command: { text: "ls" },
};
const stats = {
  operations: 1,
  subAgents: 0,
  byType: { commandExecution: 1 },
  backgroundRunning: 0,
};
const turn = {
  turnId: "t",
  ordinal: 1,
  updatedOrdinal: 3,
  status: "completed",
  itemsView: "summary",
  stats,
  items: [user, done],
};
const answers = {
  initialize: () =>
    sessionHostInitialize(
      3,
      hostId,
      { inputReceipts: true, ordinaryInput: true },
      sessionHistoryReadMethods,
      { push: false },
      false,
    ),
  "session-v2/projects/list": () => ({ hostId, projects: [{ projectId: "p", name: "P" }] }),
  "session-v2/sessions/list": () => ({
    hostId,
    projectId: "p",
    directoryVersion: 1,
    sessions: [row],
  }),
  "session-v2/sessions/open": () => ({
    session: row,
    incarnation: "i",
    watermark: 3,
    pending: { questions: [], approvals: [] },
    turns: [turn],
  }),
  "session-v2/sessions/changes": () => ({
    reset: false,
    turns: [],
    items: [],
    removed: [],
    next: 3,
    more: false,
  }),
  "session-v2/items/list": () => ({ data: [tool] }),
  "session-v2/items/read": () => ({ data: [{ ...tool, exitCode: 0 }], missing: [] }),
};
const sent = [];
const reads = [];
const send = (event) => {
  sent.push(event.method);
  reads.push(event);
  queueMicrotask(() =>
    port.observe({
      type: "session.v2.reply",
      requestId: event.requestId,
      result: sessionV3[event.method].result.parse(answers[event.method](event.params)),
    }),
  );
  return true;
};
const timers = new Set();
const delays = [];
const clock = {
  schedule: (ms, f) => (delays.push(ms), timers.add(f), () => timers.delete(f)),
};
const fire = () => {
  for (const f of [...timers]) {
    timers.delete(f);
    f();
  }
};
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const link = new MobileSessionLink({ clock });
const port = link.connect(
  { type: "auth.ok", device: { id: "d", name: "Phone" }, sessionReadHostId: hostId },
  send,
);
await settle();
await link.refreshCatalog();
const view = await link.select("s");
await settle();
const firstScreen = [...sent];
const opens = reads.filter((e) => e.method === "session-v2/sessions/open");
const firstView = opens.map((e) => e.params.initialTurnsPage?.itemsView);
const echo = link.getSnapshot().session?.session;
const changesBefore = sent.filter((m) => m === "session-v2/sessions/changes").length;
const pollingBefore = timers.size;
fire();
await settle();
const polled = sent.filter((m) => m === "session-v2/sessions/changes").length - changesBefore;
// Polling checks waiters with a lean open, never a second summary page.
const pollOpens = reads
  .filter((e) => e.method === "session-v2/sessions/open")
  .slice(opens.length)
  .map((e) => [e.params.initialTurnsPage?.itemsView, e.params.initialTurnsPage?.limit]);
const beforeExpand = sent.length;
await view.expand("t");
const expanded = reads.slice(beforeExpand).map((e) => [e.method, e.params.deferOutput]);
const detail = await view.readItems({ turnId: "t", itemIds: ["c"] });
let privateImport = "resolved";
try {
  await import("@cjhyy/code-shell-session-client");
} catch (error) {
  privateImport = error.code;
}
const snapshot = link.getSnapshot();
const result = {
  phase: snapshot.phase,
  firstScreen,
  firstView,
  sent,
  settings: snapshot.sessions.map((s) => [s.settings.model, s.effective.model]),
  echo: echo && [echo.settings.model, echo.effective.model],
  delays: [...new Set(delays)],
  pollingBefore,
  polled,
  pollOpens,
  expanded,
  polling: timers.size,
  detailExit: detail.data[0].exitCode,
  privateImport,
};
link.dispose();
result.pollingAfterDispose = timers.size;
const afterDispose = sent.length;
fire();
await settle();
result.readsAfterDispose = sent.length - afterDispose;
result.snapshotAfterDispose = [link.getSnapshot().phase, link.getSnapshot().sessions.length];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const failures = [
  result.phase === "ready" || "phase",
  // The first screen is the summary only; no item, output or diff read.
  !firstScreen.some((m) => m.startsWith("session-v2/items/")) || "first screen prefetch",
  same(firstView, ["summary"]) || "first screen view",
  same(result.settings, [["choice", "live"]]) || "directory model echo",
  same(result.echo, ["choice", "live"]) || "session model echo",
  same(result.delays, [1500]) || "poll interval",
  (pollingBefore === 1 && polled === 1 && result.polling === 1) || "foreground polling",
  pollOpens.every(([view, limit]) => view === "notLoaded" && limit === 1) || "poll prefetch",
  same(expanded, [["session-v2/items/list", true]]) || "expansion",
  result.detailExit === 0 || "detail",
  (result.pollingAfterDispose === 0 && result.readsAfterDispose === 0) || "dispose",
  same(result.snapshotAfterDispose, ["idle", 0]) || "dispose snapshot",
  // Negative control: the private client must stay unresolvable here.
  result.privateImport === "ERR_MODULE_NOT_FOUND" || "private import",
].filter((check) => check !== true);
if (failures.length) throw new Error(failures.join(", ") + " " + JSON.stringify(result));
console.log(JSON.stringify(result));
