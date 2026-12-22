import { expect, test } from "bun:test";
import { hostStorageKey } from "../src/host-target";
import { hostStoredKeys } from "../src/host-store";

test("a restarted app reads back this computer's unconfirmed messages, and only its own", () => {
  const origin = "https://one.example";
  const inputs = "cs.sessionInputAttempts.host-1.device-1";
  expect(
    hostStoredKeys(origin, [
      hostStorageKey(origin, inputs),
      hostStorageKey(origin, "cs.somethingElse"),
      hostStorageKey("https://two.example", inputs),
      "app.lastHost",
    ]),
  ).toEqual([inputs]);
});
