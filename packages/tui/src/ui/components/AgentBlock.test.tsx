import { expect, test } from "bun:test";
import React from "react";
import { AgentBlockEnd } from "./AgentBlock.js";
import { flush, mount, plainText } from "../../../../../tests/render-fixtures.js";

test("a failed agent still shows what it had written", async () => {
  const harness = mount(
    <AgentBlockEnd
      description="find the bugs"
      error="Authentication failed"
      text="I found two of the three bugs."
    />,
  );
  try {
    await flush();
    const text = plainText(harness);
    expect(text).toContain("Error");
    expect(text).toContain("Authentication failed");
    expect(text).toContain("I found two of the three bugs.");
  } finally {
    harness.unmount();
  }
});
