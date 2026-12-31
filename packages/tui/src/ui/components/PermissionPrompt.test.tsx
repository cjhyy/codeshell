import { expect, test } from "bun:test";
import React from "react";
import { flush, mount, plainText } from "../../../../../tests/render-fixtures.js";
import { PermissionPrompt } from "./PermissionPrompt.js";

test("moving from allow to deny and pressing Enter in one read refuses the request", async () => {
  const answers: boolean[] = [];
  const h = mount(
    <PermissionPrompt
      toolName="Edit"
      description="Edit"
      riskLevel="medium"
      args={{}}
      cwd="/work"
      onDecision={(approved) => answers.push(approved)}
    />,
  );
  try {
    await flush();
    h.stdin.write("\x1b[B");
    await flush();
    h.stdin.write("\x1b[A\x1b[13u");
    await flush();
    expect(answers).toEqual([false]);
  } finally {
    h.unmount();
  }
});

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
