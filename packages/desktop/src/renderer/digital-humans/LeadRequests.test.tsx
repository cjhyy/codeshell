import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type { PendingQuestion } from "../app/questionCards";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { all, content, props } from "../messages/session/SessionMessages.fixture";
import { ensureMiniDom } from "../test-utils/renderHook";
import { bucketKey } from "../transcripts";
import type { Message } from "../types";
import { LeadRequests } from "./LeadRequests";
import { TeamChatContext, type TeamChat } from "./teamChat";
import { asksInOwnChat, teamPresentation } from "./teamPresentation";

const launchId = "team.11111111-1111-4111-8111-111111111111";
const row = (id: string, role: "lead" | "member"): SessionSummary => ({
  ...{ id, title: id, createdAt: 1, updatedAt: 1, workspaceProfile: id },
  directory: {
    ...{ hostId: "h", projectId: "p", sessionId: id, createdAt: 1 },
    ...{ team: { id: launchId, role }, pendingApprovals: role === "member" ? 1 : 0 },
  } as SessionDirectoryEntry,
});
const sessions = [row("lead", "lead"), row("web", "member")];
const team: TeamView = {
  ...{ launchId, leadOnly: true, name: "Release", leadSessionId: "lead" },
  roster: ["lead", "web"].map((id) => ({ sessionId: id, profileName: id, label: id })),
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

type Request = { requestId: string; teamId?: string };
const bucket = bucketKey("p", "web");
const marker = ({ teamId }: Request) => teamId && { assignment: { teamId } };
const approval = (request: Request) =>
  ({
    ...{ sessionId: "web", requestId: request.requestId, ...marker(request) },
    request: {
      ...{ toolName: "Bash", args: { command: request.requestId } },
      ...{ description: request.requestId, riskLevel: "low" },
    },
  }) as unknown as ApprovalRequestEnvelope;
const question = (request: Request): PendingQuestion => ({
  ...{ key: "q:" + request.requestId, requestId: request.requestId, sessionId: "web", bucket },
  ...{ question: request.requestId, ...marker(request) },
});

/** The lead's chat while this window holds these requests of its member, oldest first. */
async function show(approvals: Request[], questions: Request[] = []) {
  ensureMiniDom();
  const opened: string[] = [];
  const view = teamPresentation(team, "lead", sessions, () => undefined)!;
  const held = [...approvals.map(approval), ...questions.map(question)];
  const chat = { ...view, held, select: (id: string) => void opened.push(id) };
  const el = document.createElement("div");
  root = createRoot(el);
  const messages = questions.map(({ requestId }) => ({
    ...{ kind: "ask_user", id: requestId, requestId, engineSessionId: "web" },
    ...{ question: requestId, multiSelect: false },
  })) as unknown as Message[];
  await act(async () =>
    root!.render(
      <TeamChatContext.Provider value={chat as unknown as TeamChat}>
        <LeadRequests
          drafts={() => ({}) as never}
          questions={questions.map(question)}
          holders={{ [bucket]: { messages } }}
          approvalsForBucket={(id) => (id === bucket ? approvals.map(approval) : [])}
          onDecide={async () => {}}
          onAnswer={async () => {}}
        />
      </TeamChatContext.Provider>,
    ),
  );
  const nodes = all(el);
  return {
    cards: nodes.filter((node) => props(node)["data-lead-request"]),
    chips: nodes.filter((node) => props(node)["data-member-request"]),
    own: asksInOwnChat(team, view.members[0]!, held),
    opened,
  };
}

test("a request of the member's own turn stays in its chat, and the lead's chat leads there", async () => {
  // An older Host marks nothing, so all its requests take this path.
  const { cards, chips, own, opened } = await show([{ requestId: "private" }]);
  expect(cards).toHaveLength(0);
  expect(chips).toHaveLength(1);
  expect(own).toBe(true);
  act(() => (props(chips[0]!).onClick as () => void)());
  expect(opened).toEqual(["web"]);
});

test("an assignment's approval is shown behind an earlier private one of the same member", async () => {
  const assigned = { requestId: "assigned", teamId: launchId };
  const both = await show([{ requestId: "private" }, assigned]);
  expect(both.cards).toHaveLength(1);
  expect(content(both.cards[0]!)).toContain("assigned");
  expect(content(both.cards[0]!)).not.toContain("private");
  expect(both.chips).toHaveLength(1);
  expect(both.own).toBe(true);
  act(() => root?.unmount());

  const only = await show([assigned]);
  expect([only.cards.length, only.chips.length, only.own]).toEqual([1, 0, false]);
  act(() => root?.unmount());

  const other = await show([{ requestId: "other", teamId: "team.other" }]);
  expect([other.cards.length, other.chips.length, other.own]).toEqual([0, 1, true]);
});

test("a question follows the same rule, and a count without its request leads to the member", async () => {
  const asked = await show([], [{ requestId: "mine" }, { requestId: "theirs", teamId: launchId }]);
  expect(asked.cards.map((card) => props(card)["data-question-request"])).toEqual(["theirs"]);
  expect(asked.chips).toHaveLength(1);
  act(() => root?.unmount());
  const none = await show([]);
  expect([none.cards.length, none.chips.length, none.own]).toEqual([0, 0, true]);
});
