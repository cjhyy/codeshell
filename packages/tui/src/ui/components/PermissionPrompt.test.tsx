import { expect, test } from "bun:test";
import React from "react";
import { flush, mount, plainText } from "../../../../../tests/render-fixtures.js";
import { PermissionPrompt } from "./PermissionPrompt.js";

test.each([
  ["git status", "git"],
  ["LC_ALL=C sort a.txt", "LC_ALL=C sort"],
  ["# let's see\ntime -p make", "time -p make"],
])("names what an answer for the session would allow: %s", async (command, allowed) => {
  const harness = mount(
    <PermissionPrompt
      toolName="Bash"
      description="Run shell command"
      riskLevel="medium"
      args={{ command }}
      cwd="/work"
      onDecision={() => {}}
    />,
  );
  try {
    await flush();
    const text = plainText(harness);
    expect(text).toContain(`Yes, allow \`${allowed}\` for this session`);
    expect(text).toContain(`Yes, allow \`${allowed}\` for this project (saved)`);
  } finally {
    harness.unmount();
  }
});
