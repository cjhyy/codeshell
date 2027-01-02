import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "@cjhyy/code-shell-session-client";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { all, props } from "../messages/session/SessionMessages.fixture";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { bucketKey } from "../transcripts";
import { LeadRequests } from "./LeadRequests";
import { TeamChatContext, type TeamChat } from "./teamChat";
import { relayedByLead, teamPresentation } from "./teamPresentation";
import { useGroupRoster } from "./useGroupRoster";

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

/** The open team of this window, after the Host said who can be relayed. */
async function open(unrelayable?: string[]) {
  const reads: string[] = [];
  const client = {
    ...{ authorityEpoch: Symbol(), hello: {} },
    botGroup: async ({ sessionId }: SessionDirectoryEntry) => {
      reads.push(sessionId);
      const group = { name: "Release", leadOnly: true, roster: team.roster };
      return { group, unavailable: [], ...(unrelayable && { unrelayable }) };
    },
  } as unknown as SessionClient;
  const hook = await renderHook(() => useGroupRoster(client, team, sessions));
  await act(async () => {});
  const current = hook.result.current!;
  await act(async () => void (await hook.unmount()));
  expect(reads).toEqual(["lead"]);
  return current;
}

async function cards(view: TeamView) {
  ensureMiniDom();
  const chat = teamPresentation(view, "lead", sessions, () => undefined) as unknown as TeamChat;
  const approval = {
    ...{ sessionId: "web", requestId: "r", expiresAt: undefined },
    request: { toolName: "Bash", args: { command: "ls" }, description: "ls", riskLevel: "low" },
  } as unknown as ApprovalRequestEnvelope;
  const el = document.createElement("div");
  root = createRoot(el);
  await act(async () =>
    root!.render(
      <TeamChatContext.Provider value={chat}>
        <LeadRequests
          drafts={() => ({}) as never}
          questions={[]}
          holders={{}}
          approvalForBucket={(bucket) => (bucket === bucketKey("p", "web") ? approval : null)}
          onDecide={async () => {}}
          onAnswer={async () => {}}
        />
      </TeamChatContext.Provider>,
    ),
  );
  return all(el).filter((node) => props(node)["data-lead-request"]).length;
}

test("the lead's chat shows a member's approval only where the Host would relay it", async () => {
  expect(await cards(await open())).toBe(1);
  const own = await open(["web"]);
  expect(await cards(own)).toBe(0);
  // It is still a waiting member of the team, with the same roster.
  const chat = teamPresentation(own, "lead", sessions, () => undefined)!;
  expect(chat.waiting.map((member) => member.sessionId)).toEqual(["web"]);
  expect(own.roster).toEqual(team.roster);
  // The panel leads to the chat that has the request.
  expect(relayedByLead(own, chat.members[0]!)).toBe(false);
});
