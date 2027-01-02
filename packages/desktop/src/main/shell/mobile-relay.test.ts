import { expect, test } from "bun:test";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { relayableLines, verifyMobileRelay } from "./mobile-relay.js";

const lead = { sessionId: "lead", projectId: "project", hostId: "host" };
const relay = { ...lead, teamId: "team.a" };
const group = {
  name: "Release",
  leadOnly: true,
  roster: ["manager", "web"].map((profileName) => ({ profileName, label: profileName })),
};

/** A Host that proves only the assignment's request. */
function host(answer: object = { ...lead, teamId: "team.a", group }) {
  const asked: unknown[] = [];
  const callBusiness = (async (method: string, input: { params: { relayFor: any } }) => {
    asked.push([method, input]);
    return input.params.relayFor.requestId === "assigned"
      ? { result: { kind: "group", unavailable: [], ...answer } }
      : { error: { code: -32010, message: "denied" } };
  }) as unknown as CallShellBusiness;
  const verify = (requestId: string) =>
    verifyMobileRelay(callBusiness, {
      ...{ deviceId: "phone", viewerId: "tab", sessionId: "member", requestId, relay },
      signal: new AbortController().signal,
    });
  return { asked, verify };
}

const line = (requestId: string) =>
  JSON.stringify({ method: "agent/approvalRequest", params: { sessionId: "member", requestId } });

test("the proof names the request, and accepts only this lead's own team", async () => {
  const f = host();
  expect(await f.verify("assigned")).toBe(true);
  expect(f.asked).toEqual([
    [
      "mobile/sessionV2Read",
      {
        ...{ deviceId: "phone", viewerId: "tab", sessionVersion: 3 },
        method: "session-v2/sessions/bots",
        params: {
          ...{ kind: "group", ...lead },
          relayFor: { teamId: "team.a", sessionId: "member", requestId: "assigned" },
        },
      },
    ],
  ]);
  expect(await f.verify("private")).toBe(false);
  for (const change of [
    { teamId: "team.b" },
    { sessionId: "another" },
    { group: { ...group, leadOnly: undefined } },
  ])
    expect(await host({ ...lead, teamId: "team.a", group, ...change }).verify("assigned")).toBe(
      false,
    );
});

test("a replay to the lead's chat keeps only the requests that pass the proof", async () => {
  const { verify } = host();
  const lines = [line("private"), line("assigned")];
  expect(await relayableLines(lines, verify)).toEqual([line("assigned")]);
  const failing = async () => Promise.reject(new Error("storage"));
  expect(await relayableLines(lines, failing)).toEqual([]);
});
