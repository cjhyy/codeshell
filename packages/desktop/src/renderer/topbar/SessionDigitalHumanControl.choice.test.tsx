import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionDigitalHumanControl } from "./SessionDigitalHumanControl";

const scenarios: Record<string, string> = {
  "inherit-to-none": "an inheriting Session can choose no digital human",
  "none-badge-to-inherit":
    "a none Session shows its own badge and can return to the project default",
  "named-to-none": "a named Session can switch to no digital human",
  "session-switch-closes-menu": "switching Session closes the menu without emitting a choice",
  disabled: "a busy Session cannot change its choice",
};

describe("SessionDigitalHumanControl three-state choice", () => {
  for (const [scenario, description] of Object.entries(scenarios)) {
    test(description, () => {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          fileURLToPath(
            new URL("./SessionDigitalHumanControl.choice.fixture.tsx", import.meta.url),
          ),
          scenario,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
        exitCode: 0,
        stderr: "",
      });
    });
  }

  test("none is visible even with an empty library; inherit with an empty library stays hidden", () => {
    const none = renderToStaticMarkup(
      <SessionDigitalHumanControl
        sessionId="s"
        profiles={[]}
        choice={{ kind: "none" }}
        onChoiceChange={() => {}}
      />,
    );
    expect(none).toContain('data-session-profile-none="true"');
    expect(none).toContain("无数字人");
    const inherit = renderToStaticMarkup(
      <SessionDigitalHumanControl sessionId="s" profiles={[]} onProfileChange={() => {}} />,
    );
    expect(inherit).toBe("");
  });

  test("an explicit choice wins over a stale legacy name", () => {
    const html = renderToStaticMarkup(
      <SessionDigitalHumanControl
        sessionId="s"
        profile="pm"
        profiles={[{ name: "pm", label: "产品经理" }]}
        choice={{ kind: "none" }}
        onChoiceChange={() => {}}
      />,
    );
    expect(html).not.toContain("产品经理");
    expect(html).toContain('data-session-profile-none="true"');
  });
});
