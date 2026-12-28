import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { UI_LANGUAGE_STORAGE_KEY } from "../uiLanguage";

ensureMiniDom();
const { ApprovalCard } = await import("./ApprovalCard");
const { RiskPill } = await import("./RiskPill");

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function textOf(node: any): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}

let root: Root;
let container: HTMLElement;
let language: "zh" | "en";
let storageBefore: PropertyDescriptor | undefined;

beforeEach(() => {
  ensureMiniDom();
  language = "zh";
  storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => (key === UI_LANGUAGE_STORAGE_KEY ? language : null) },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flushMicrotasks();
  });
  document.body.removeChild(container);
  if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

async function render(child: React.ReactNode) {
  await act(async () => {
    root.render(child);
    await flushMicrotasks();
  });
}

function envelope(args: Record<string, unknown>, riskLevel?: "low" | "medium" | "high") {
  return {
    sessionId: "s1",
    requestId: "r1",
    request: { toolName: "Bash", args, riskLevel },
  } as ApprovalRequestEnvelope;
}

describe("ApprovalCard disclosure", () => {
  test.each(["zh", "en"] as const)(
    "%s raw arguments are labelled, complete, keyboard reachable, and independent of decisions",
    async (locale) => {
      language = locale;
      const decisions: unknown[] = [];
      const args = {
        command: "git status",
        payload: "long-json-segment/".repeat(500) + "JSON-TAIL",
      };
      await render(
        <ApprovalCard
          envelope={envelope(args, "medium")}
          onDecide={(...decision) => {
            decisions.push(decision);
          }}
        />,
      );
      const toggle = nodes(container).find(
        (node) => node.tagName === "BUTTON" && props(node)["aria-controls"],
      );
      expect(props(toggle)["aria-expanded"]).toBe(true);
      expect(textOf(container)).toContain("JSON-TAIL");
      await act(async () => props(toggle).onClick());
      expect(textOf(toggle)).toBe(locale === "zh" ? "展开原始参数" : "Show raw arguments");
      expect(props(toggle).type).toBe("button");
      expect(props(toggle)["aria-expanded"]).toBe(false);
      const panel = nodes(container).find(
        (node) => props(node).id === props(toggle)["aria-controls"],
      );
      expect(panel).toBeDefined();
      expect(props(panel).hidden).toBe(true);
      expect(nodes(panel).some((node) => node.tagName === "PRE")).toBe(false);
      await act(async () => props(toggle).onClick());
      expect(props(toggle)["aria-expanded"]).toBe(true);
      expect(textOf(toggle)).toBe(locale === "zh" ? "收起原始参数" : "Hide raw arguments");
      expect(props(panel).hidden).toBe(false);
      const raw = nodes(panel).find((node) => node.tagName === "PRE");
      expect(textOf(raw)).toBe(JSON.stringify(args, null, 2));
      expect(props(raw)["aria-label"]).toBe(locale === "zh" ? "原始参数" : "Raw arguments");
      expect(props(raw).tabIndex).toBe(0);
      raw.focus();
      expect(document.activeElement).toBe(raw);
      toggle.focus();
      await act(async () => props(toggle).onClick());
      expect(props(toggle)["aria-expanded"]).toBe(false);
      expect(props(panel).hidden).toBe(true);
      expect(document.activeElement).toBe(toggle);
      expect(decisions).toEqual([]);
    },
  );

  test.each(["zh", "en"] as const)(
    "%s risk labels describe all levels without changing their tones",
    async (locale) => {
      language = locale;
      await render(
        <>
          <RiskPill level="low" />
          <RiskPill level="medium" />
          <RiskPill level="high" />
        </>,
      );
      const pills = nodes(container).filter((node) => node.tagName === "SPAN");
      expect(pills.map(textOf)).toEqual(
        locale === "zh" ? ["低风险", "中风险", "高风险"] : ["Low risk", "Medium risk", "High risk"],
      );
      expect(props(pills[0]).className).toContain("text-status-ok");
      expect(props(pills[1]).className).toContain("text-status-warn");
      expect(props(pills[2]).className).toContain("text-status-err");
    },
  );

  test.each(["zh", "en"] as const)(
    "%s an MCP tool goes by the names of its server and the tool there",
    async (locale) => {
      language = locale;
      const request = {
        toolName: "mcp____send_1a2b3c4d",
        mcp: { server: "微信", tool: "send" },
        args: { text: "hello" },
        description: 'MCP server "微信", tool "send"\n\nReason:\nchecked by a hook',
        riskLevel: "medium" as const,
      };
      await render(
        <ApprovalCard
          envelope={{ sessionId: "s1", requestId: "r1", request }}
          onDecide={() => undefined}
        />,
      );
      expect(textOf(container)).toContain("微信 · send");
      expect(textOf(container)).toContain("checked by a hook");
      expect(textOf(container)).not.toContain("mcp____send");
    },
  );

  test("engine-supplied risk still takes precedence over the heuristic", async () => {
    await render(
      <ApprovalCard
        envelope={envelope({ command: "git status" }, "high")}
        onDecide={() => undefined}
      />,
    );
    expect(textOf(container)).toContain("高风险");
    expect(textOf(container)).not.toContain("低风险");
  });

  test("requests without an explicit risk still use the existing heuristic", async () => {
    await render(
      <ApprovalCard
        envelope={envelope({ command: "rm -rf /tmp/example" })}
        onDecide={() => undefined}
      />,
    );
    expect(textOf(container)).toContain("高风险");
  });

  test("waits for acceptance, blocks repeated clicks, and restores decisions after delivery failure", async () => {
    let reject!: (error: Error) => void;
    let resolve!: () => void;
    let attempts = 0;
    const first = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const retry = new Promise<void>((accept) => {
      resolve = accept;
    });
    await render(
      <ApprovalCard
        envelope={envelope({ command: "git status" })}
        onDecide={() => (++attempts === 1 ? first : retry)}
      />,
    );
    const approve = nodes(container).find(
      (node) => node.tagName === "BUTTON" && textOf(node) === "仅本次批准",
    );
    await act(async () => {
      props(approve).onClick();
      props(approve).onClick();
      await flushMicrotasks();
    });
    expect(attempts).toBe(1);
    expect(textOf(container)).toContain("正在提交决定");
    expect(textOf(container)).not.toContain("已批准");
    await act(async () => {
      reject(new Error("worker disconnected"));
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worker disconnected");
    expect(nodes(container).some((node) => props(node).role === "alert")).toBe(true);
    await act(async () => {
      const retryButton = nodes(container).find(
        (node) => node.tagName === "BUTTON" && textOf(node) === "仅本次批准",
      );
      props(retryButton).onClick();
      await flushMicrotasks();
    });
    expect(attempts).toBe(2);
    expect(textOf(container)).not.toContain("worker disconnected");
    await act(async () => {
      resolve();
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("已批准");
    expect(textOf(container)).not.toContain("正在提交决定");
  });

  test("does not carry a settled or in-flight decision into another session with the same request ID", async () => {
    let resolve!: () => void;
    const delivery = new Promise<void>((accept) => {
      resolve = accept;
    });
    const first = envelope({ command: "first" });
    await render(<ApprovalCard envelope={first} onDecide={() => delivery} />);
    await act(async () => {
      props(
        nodes(container).find((node) => node.tagName === "BUTTON" && textOf(node) === "仅本次批准"),
      ).onClick();
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("正在提交决定");
    const second = { ...envelope({ command: "second" }), sessionId: "another-session" };
    await render(<ApprovalCard envelope={second} onDecide={() => undefined} />);
    expect(textOf(container)).toContain("仅本次批准");
    expect(textOf(container)).not.toContain("正在提交决定");
    await act(async () => {
      resolve();
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("已批准");
    expect(textOf(container)).toContain("仅本次批准");
  });
});

describe("protected application card", () => {
  const asking = (app: string) =>
    ({
      sessionId: "s1",
      requestId: `protected-${app}`,
      source: "external-runtime",
      request: {
        toolName: "Computer use",
        args: {},
        riskLevel: "high",
        windowOnly: true,
        protectedApp: { app, action: "click" },
      },
    }) as unknown as ApprovalRequestEnvelope;

  test.each([
    [
      "zh",
      "com.apple.terminal",
      "操控 Terminal",
      ["允许这一次", "本会话内都允许", "拒绝"],
      "任意命令",
    ],
    [
      "en",
      "com.cmuxterm.app",
      "Control cmux",
      ["Allow this once", "Allow for this session", "Deny"],
      "any command",
    ],
  ] as const)("%s names the app and offers exactly three answers", async (...row) => {
    const [locale, app, title, labels, risk] = row;
    language = locale;
    const decisions: unknown[][] = [];
    await render(
      <ApprovalCard
        envelope={asking(app)}
        onDecide={(...decision) => void decisions.push(decision)}
      />,
    );
    expect(textOf(container)).toContain(title);
    expect(textOf(container)).toContain(risk);
    const buttons = nodes(container).filter((node) => node.tagName === "BUTTON");
    const answers = labels.map((label) => buttons.find((node) => textOf(node) === label));
    expect(answers.every(Boolean)).toBe(true);
    expect(textOf(container)).not.toContain(locale === "zh" ? "更多范围" : "More scopes");
    await act(async () => props(answers[1]).onClick());
    expect(decisions[0]?.[0]).toBe("approve");
    expect(decisions[0]?.[2]).toBe("session");
  });

  test("CodeShell itself and system login dialogs carry the prominent warning", async () => {
    for (const [app, text, prominent] of [
      ["codeshell", "自己批准自己", true],
      ["com.apple.securityagent", "密码、指纹", true],
      ["com.apple.terminal", "任意命令", false],
    ] as const) {
      await render(<ApprovalCard envelope={asking(app)} onDecide={() => {}} />);
      const note = nodes(container).find((node) => props(node)["data-protected-risk"]);
      expect(textOf(note)).toContain(text);
      expect(String(props(note).className).includes("border-status-err")).toBe(prominent);
    }
  });
});
