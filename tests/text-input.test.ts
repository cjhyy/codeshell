import { expect, test } from "bun:test";
import React, { useState } from "react";
import TextInput from "../packages/tui/src/ui/components/TextInput.js";
import { flush, mount, plainText } from "./render-fixtures";

function settleInput(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 75));
}

test("TextInput Delete removes the character at the cursor", async () => {
  let latest = "abc";

  function Harness() {
    const [value, setValue] = useState("abc");
    return React.createElement(TextInput, {
      value,
      onChange: (next: string) => {
        latest = next;
        setValue(next);
      },
    });
  }

  const h = mount(React.createElement(Harness));
  try {
    await flush();
    h.stdin.write("\x1b[D");
    await settleInput();
    await flush();
    h.stdin.write("\x1b[3~");
    await settleInput();
    await flush();

    expect(latest).toBe("ab");
  } finally {
    h.unmount();
  }
});

test("TextInput quotes loaded controls while keeping edits and the submitted value intact", async () => {
  const value = "A\u001b[31m\u202eZ";
  let submitted = "";
  const h = mount(
    React.createElement(TextInput, {
      value,
      onChange: () => {},
      onSubmit: (s: string) => {
        submitted = s;
      },
    }),
  );
  try {
    await flush();
    expect(plainText(h)).toContain("A\\u001b[31m\\u202eZ");
    h.stdin.write("\u001b[D");
    await settleInput();
    await flush();
    expect(plainText(h)).toContain("A\\u001b[31m\\u202eZ");
    h.stdin.write("\u001b[13u");
    await settleInput();
    expect(submitted).toBe(value);
  } finally {
    h.unmount();
  }
});
