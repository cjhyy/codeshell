import { describe, expect, test } from "bun:test";
import type { OutputJournalPage } from "@cjhyy/code-shell-core/internal";
import { HubStreamCoverage } from "../../../../server/src/hub/stream-coverage";
import {
  replyToHostSessionQuery,
  type HostSessionStorage,
} from "../../../../server/src/serve/host-session-query";
import {
  hydrateCloudHistory,
  type CloudSessionDetail,
  type CloudStreamPayload,
} from "./cloudHistory";

// The real Host query reply is fed into the real Desktop consumer, in memory:
// no server, socket, worker or session directory is involved.

const cwd = "/hub/workspace";
const unavailable: OutputJournalPage = {
  version: 1,
  status: "unavailable",
  frames: [],
  complete: true,
};
const durable = [
  { id: "m", type: "session_meta", data: {} },
  {
    id: "u1",
    type: "message",
    data: { role: "user", content: "first question", clientMessageId: "input-1" },
  },
  { id: "a1", type: "message", data: { role: "assistant", content: "saved answer" } },
];

function hostDetail(setup: (coverage: HubStreamCoverage) => void, running = true) {
  const storage: HostSessionStorage = {
    readState: (sessionId) => ({ sessionId, cwd, status: "active", turnCount: 1 }) as never,
    readTranscript: () => durable.slice(),
    readJournal: () => unavailable,
    readLegacyBase: () => ({ complete: false, events: [] }),
  };
  const coverage = new HubStreamCoverage();
  setup(coverage);
  const reply = replyToHostSessionQuery(
    {
      id: 1,
      method: "agent/query",
      params: { type: "session_detail", sessionId: "s", outputRecovery: true },
    },
    { storage, workspaceCwd: cwd, coverage, isRunning: () => running, list: () => [] },
  ) as string;
  return { detail: JSON.parse(reply).result.data as CloudSessionDetail, coverage };
}

const hydrate = (detail: CloudSessionDetail, buffered: CloudStreamPayload[] = []) =>
  hydrateCloudHistory({
    detail,
    buffered,
    read: async () => unavailable,
    coverage: async () => ({ unpaired: false, inputIds: [] }),
    canContinue: () => true,
  });

const texts = (state: Awaited<ReturnType<typeof hydrate>>["state"]) =>
  state.messages.map((message) => `${message.kind}:${"text" in message ? message.text : ""}`);

describe("running no-journal Session answered durably by the Hub", () => {
  test("a proven durable prefix is shown as partial, never as complete", async () => {
    const { detail } = hostDetail((coverage) => {
      coverage.begin("s", "run", false);
      coverage.append("s", { type: "text_delta", text: "unsaved tail" });
    });
    expect(detail.liveTailPending).toBe(true);
    const restored = await hydrate(detail);
    expect(restored.partial).toBe(true);
    expect(texts(restored.state)).toEqual(["user:first question", "assistant:saved answer"]);
    expect(texts(restored.state).join()).not.toContain("unsaved tail");
  });

  test("live notifications are held out of a partial view instead of being joined to it", async () => {
    const { detail, coverage } = hostDetail((c) => c.begin("s", "run", false));
    const later = coverage.append("s", { type: "text_delta", text: "late tail" });
    const restored = await hydrate(detail, [
      {
        sessionId: "s",
        event: { type: "text_delta", text: "late tail" },
        hubEpoch: later.epoch,
        hubSequence: later.sequence,
      },
    ]);
    expect(restored.partial).toBe(true);
    expect(texts(restored.state).join()).not.toContain("late tail");
  });

  test("without proof the truncated snapshot still fails closed", async () => {
    const cases: Array<[string, CloudSessionDetail]> = [];
    // Unpaired visible output: no hint; the coverage gate rejects it too.
    cases.push([
      "unpaired",
      hostDetail((coverage) => {
        coverage.begin("s", "run", false);
        coverage.append("s", { type: "tool_use_start", toolUseId: "t" });
      }).detail,
    ]);
    // Accepted input without a durable anchor.
    cases.push([
      "pending input",
      hostDetail((coverage) => {
        coverage.begin("s", "run", false);
        coverage.append("s", { type: "session_user_message", clientMessageId: "input-2" });
      }).detail,
    ]);
    // A hint copied onto an idle answer is not trusted.
    const idle = hostDetail((coverage) => coverage.begin("s", "run", false), false).detail;
    cases.push(["idle", { ...idle, liveTailPending: true }]);
    // An older Host never sends the hint.
    const old = hostDetail((coverage) => coverage.begin("s", "run", false)).detail;
    cases.push(["old host", { ...old, liveTailPending: undefined }]);
    for (const [name, detail] of cases) {
      expect(detail.liveStream?.truncated, name).toBe(true);
      await expect(hydrate(detail), name).rejects.toThrow();
    }
  });

  test("journal evidence or a foreign epoch overrides the hint", async () => {
    const { detail } = hostDetail((coverage) => coverage.begin("s", "run", false));
    expect(detail.liveTailPending).toBe(true);
    await expect(
      hydrate({ ...detail, outputCoverage: { ...detail.outputCoverage!, journalIdentity: "j" } }),
    ).rejects.toThrow("journal is unavailable");
    await expect(
      hydrate({ ...detail, outputCoverage: { ...detail.outputCoverage!, outputCursor: "c" } }),
    ).rejects.toThrow("journal is unavailable");
    await expect(
      hydrate(detail, [{ sessionId: "s", event: { type: "text_delta", outputCursor: "c" } }]),
    ).rejects.toThrow("journal is unavailable");
    await expect(
      hydrate(detail, [
        {
          sessionId: "s",
          event: { type: "text_delta", text: "x" },
          hubEpoch: "another-hub",
          hubSequence: 1,
        },
      ]),
    ).rejects.toThrow("stream changed");
  });
});
