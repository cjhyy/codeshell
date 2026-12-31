import { expect, test } from "bun:test";
import { environmentPatch, environmentValues, envTextOf } from "./environmentPatch";

test("a malformed variable reports its line without exposing its value", () => {
  for (const line of ["F:new-private", "=new-private", "missing"]) {
    const change = () => environmentPatch({ F: "old" }, "# comment\n\n" + line);
    expect(change).toThrow(/3/);
    expect(change).not.toThrow(/new-private/);
  }
});

test("deleting a line sends null without resending untouched variables", () => {
  expect(
    environmentPatch(
      { TOKEN: "old", KEEP: "value", EMPTY: "before" },
      "KEEP=value\nEMPTY=\nNEW=a=b",
    ),
  ).toEqual({
    TOKEN: null,
    EMPTY: "",
    NEW: "a=b",
  });
  expect(environmentPatch({ TOKEN: "old" }, "")).toEqual({ TOKEN: null });
});

test("editing a neighbor or deleting an entire PEM entry preserves all other original values", () => {
  const before = { PEM: "-----BEGIN KEY-----\nabc=\n-----END KEY-----", A: "1", B: " padded " };
  expect(environmentPatch(before, "PEM=" + before.PEM + "\nA=2\nB= padded ")).toEqual({ A: "2" });
  expect(environmentPatch(before, "A=2\nB= padded ")).toEqual({ A: "2", PEM: null });
  expect(() => environmentPatch(before, "PEM=-----BEGIN KEY-----\nA=2")).toThrow();
  expect(() => environmentPatch(before, "PEM=" + before.PEM + "\ninvalid")).toThrow(/4/);
});

test.each(["\r\n", "\r"])("textarea normalization preserves stored line breaks (%j)", (ending) => {
  const before = {
    PEM: ["-----BEGIN KEY-----", "abc=", "-----END KEY-----"].join(ending),
    MULTI: "first" + ending + "PROJECT=embedded" + ending,
    A: "1",
  };
  // The textarea returns LF on the first edit, even for untouched entries.
  const value = envTextOf(before).replace(/\r\n?/g, "\n").replace("A=1", "A=2");
  expect(environmentPatch(before, value)).toEqual({ A: "2" });
  expect(environmentValues(before, value)).toEqual({ ...before, A: "2" });
  expect(environmentPatch(before, "A=2")).toEqual({ PEM: null, MULTI: null, A: "2" });
});

test("editing or deleting a multiline header cannot turn the body into an assignment", () => {
  const before = { MULTI: "first\nPROJECT=embedded", A: "1" };
  for (const header of ["MULTI=changed\n", ""]) {
    const save = () => environmentPatch(before, header + "PROJECT=embedded\nA=2");
    expect(save).toThrow();
    expect(save).not.toThrow(/embedded/);
  }
  expect(environmentPatch(before, "MULTI=single\nA=2")).toEqual({ MULTI: "single", A: "2" });
});
