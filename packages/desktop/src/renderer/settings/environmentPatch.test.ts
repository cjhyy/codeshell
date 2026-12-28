import { expect, test } from "bun:test";
import { environmentPatch } from "./environmentPatch";

test("deleting a line sends null without resending untouched variables", () => {
  expect(
    environmentPatch("TOKEN=old\nKEEP=value\nEMPTY=before", "KEEP=value\nEMPTY=\nNEW=a=b"),
  ).toEqual({
    TOKEN: null,
    EMPTY: "",
    NEW: "a=b",
  });
  expect(environmentPatch("TOKEN=old", "")).toEqual({ TOKEN: null });
});
