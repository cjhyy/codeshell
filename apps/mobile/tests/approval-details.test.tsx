import "./react-native-fixture";
import { afterEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { PermissionClassifier } from "../../../packages/core/src/tool-system/permission";
import type { ApprovalRequest } from "../../../packages/core/src/types";
import { codexNativeApprovalPresentation } from "../../../packages/coding/src/external-runtimes/codex/approval-presentation";
import { summarizeApproval } from "../../../packages/web/src/lib/riskClassify";
import { roomApprovalCard } from "../../../packages/web/src/hooks/roomApprovalReview";
import type { PendingApproval } from "../../../packages/web/src/hooks/pendingApproval";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";

let language: "zh" | "en" = "zh";
const t: PhoneTranslate = (key, args) => phoneTranslate(language, key, args);
mock.module("../src/phone-language", () => ({ usePhoneLanguage: () => ({ language, t }) }));
// Expo resolves one copy of React. The two test workspaces have separate copies.
mock.module("@codeshell/web/approvalDeadline", () => ({ useNow: () => 1 }));
const { ApprovalCard } = await import("../src/ApprovalCard");
let root: Root | undefined;
afterEach(async () => {
  language = "zh";
  await act(async () => root?.unmount());
  root = undefined;
});

async function toolCard(toolName: string, args: Record<string, unknown>): Promise<PendingApproval> {
  let request!: ApprovalRequest;
  const classifier = new PermissionClassifier([], "default", {
    async requestApproval(value) {
      request = JSON.parse(JSON.stringify(value));
      return { approved: false };
    },
  });
  await classifier.handleAskResult(toolName, args, undefined, { sessionId: "s1" });
  return {
    toolName: request.toolName,
    requestId: "request",
    pathScoped: false,
    ...summarizeApproval(request.args, request.riskLevel, request.toolName, request.description),
  };
}

async function render(approval: PendingApproval) {
  ensureMiniDom();
  const node = document.createElement("div");
  root = createRoot(node);
  const decisions: string[] = [];
  const answers: (string | undefined)[] = [];
  await act(async () =>
    root!.render(
      <ApprovalCard
        approval={approval}
        rememberScope
        respond={(_id, decision, options) => {
          decisions.push(decision);
          answers.push(options?.answer);
        }}
      />,
    ),
  );
  const nodes = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(nodes)];
  const text = (n: any): string =>
    n.childNodes?.length
      ? Array.from(n.childNodes).map(text).join("")
      : (n.nodeValue ?? n.textContent ?? "");
  const button = (label: string) =>
    nodes(node).find((n) => n.tagName?.toLowerCase() === "button" && text(n) === label);
  function props(n: any) {
    return n[Object.keys(n).find((key) => key.startsWith("__reactProps"))!];
  }
  return {
    decisions,
    answers,
    input: () => props(nodes(node).find((n) => n.tagName === "INPUT")),
    button,
    text: () => text(node),
    press: (label: string) =>
      act(async () => {
        const item = button(label);
        expect(item).toBeDefined();
        props(item).onClick();
      }),
  };
}

test.each(["zh", "en"] as const)(
  "the answer control has a distinct name from sending a chat (%s)",
  async (lang) => {
    language = lang;
    const card = await render({
      toolName: "__ask_user__",
      requestId: "ask",
      sessionId: "peer",
      summary: "Which revision?",
      description: "",
      pathScoped: false,
      risk: "low",
      relayedBy: { sessionId: "owner", teamId: "team.a", projectId: "workspace", hostId: "host" },
    });
    expect(card.button(t("questionAnswer"))).toBeDefined();
    expect(card.button(t("send"))).toBeUndefined();
  },
);

test("a relayed question sends the latest native edit even when Answer is tapped in the same batch", async () => {
  const card = await render({
    toolName: "__ask_user__",
    requestId: "ask",
    sessionId: "peer",
    summary: "Which revision?",
    description: "",
    pathScoped: false,
    risk: "low",
    relayedBy: { sessionId: "owner", teamId: "team.a", projectId: "workspace", hostId: "host" },
  });
  const edit = (value: string) => card.input().onInput({ target: { value } });
  await act(async () => edit("6"));
  expect(card.input().value).toBeUndefined();
  await act(async () => {
    edit("   ");
    await card.press(t("questionAnswer"));
  });
  expect(card.decisions).toEqual([]);
  await act(async () => edit("67"));
  await act(async () => {
    edit("6749");
    edit("674903 ");
    await card.press(t("questionAnswer"));
  });
  expect(card.answers).toEqual(["674903"]);
});

test("an MCP install names the package, flags and environment without printing their secrets", async () => {
  const card = await render(
    await toolCard("InstallCapability", {
      action: "install",
      kind: "mcp",
      scope: "user",
      name: "helper",
      command: "npx",
      args: ["-y", "fixture-package"],
      env_vars: ["GITHUB_TOKEN"],
      env: { PRIVATE: "fixture-secret" },
    }),
  );
  for (const value of ["npx", "-y", "fixture-package", "GITHUB_TOKEN", "PRIVATE"])
    expect(card.text()).toContain(value);
  expect(card.text()).not.toContain("fixture-secret");
});

test("Codex network and directory details survive room projection", async () => {
  const native = codexNativeApprovalPresentation("item/commandExecution/requestApproval", {
    command: "npm test",
    cwd: "/workspace",
    networkApprovalContext: { host: "repo.example", protocol: "https" },
    reason: "fetch dependency",
  });
  const card = await render(
    roomApprovalCard("room", {
      toolName: "Bash",
      requestId: "id",
      description: native.description,
      input: native.args,
    }),
  );
  for (const value of [
    "/workspace",
    "repo.example",
    "https",
    "fetch dependency",
    "npm test",
    native.description,
  ])
    expect(card.text()).toContain(value);
});

test("Claude Code shows the working directory, explanation and actual argument list", async () => {
  const card = await render(
    roomApprovalCard("room", {
      toolName: "Bash",
      requestId: "other",
      description: "Read package metadata",
      input: { command: "node", args: ["inspect.js", "--token", "private-token"], cwd: "/demo" },
    }),
  );
  for (const fact of ["Read package metadata", "inspect.js", "/demo", "--token"])
    expect(card.text()).toContain(fact);
  expect(card.text()).not.toContain("private-token");
});

test.each(["zh", "en"] as const)(
  "%s shows how much of a write remains, then its exact tail",
  async (locale) => {
    language = locale;
    const card = await render(
      await toolCard("Write", {
        file_path: "test.txt",
        content: "start\u202e" + "🐾".repeat(500) + "END-OF-WRITE",
      }),
    );
    expect(card.text()).toContain("test.txt");
    expect(card.text()).toContain("\\u{202e}");
    expect(card.text()).not.toContain("\u202e");
    expect(card.text()).not.toContain("END-OF-WRITE");
    expect(card.text()).toMatch(
      locale === "en" ? /\d+ characters hidden/ : /还有 \d+ 个字符未显示/,
    );
    await card.press(t("approvalViewAll"));
    expect(card.text()).toContain("END-OF-WRITE");
    expect(card.decisions).toEqual([]);
    await card.press(t("homeOnce"));
    expect(card.decisions).toEqual(["approve"]);
  },
);

test("an over-budget UTF-8 payload can only be denied", async () => {
  const card = await render(
    await toolCard("Write", { file_path: "test.txt", content: "字".repeat(350000) }),
  );
  expect(card.text()).toContain(t("approvalTooLong"));
  expect(card.button(t("allow"))).toBeUndefined();
  expect(card.button(t("homeOnce"))).toBeUndefined();
  expect(card.button(t("homeOther") + " ⌄")).toBeUndefined();
  await card.press(t("deny"));
  expect(card.decisions).toEqual(["reject"]);
});
