import { expect, test } from "bun:test";
import {
  agentDeliveryMessage,
  readRunDelivery,
  steerWasNotSent,
  SESSION_INPUT_NOT_POSTED,
  SESSION_INPUT_PORT_CHANGED,
  sessionInputAwaitingConfirmation,
} from "./agent-delivery";

test("the window reads back exactly the delivery state the preload wrote", () => {
  for (const delivery of ["not_sent", "unknown"] as const) {
    const text = `${agentDeliveryMessage("agent/run", delivery, "Desktop Host reconnecting")} (-32011)`;
    expect(readRunDelivery(new Error(text), "input")).toBe(delivery);
    expect(readRunDelivery(text, "input")).toBe(delivery);
  }
  // The preload's established wording is the contract; it must not drift.
  expect(agentDeliveryMessage("agent/run", "not_sent", "x")).toBe("agent/run was not sent: x");
  expect(agentDeliveryMessage("agent/run", "unknown", "x")).toBe(
    "agent/run delivery is unknown; check the session before trying again: x",
  );
});

test("session input failures map to the side of the post they ended on", () => {
  expect(readRunDelivery(new Error(SESSION_INPUT_NOT_POSTED), "input")).toBe("not_sent");
  expect(readRunDelivery(new Error(`${SESSION_INPUT_PORT_CHANGED} (-32010)`), "input")).toBe(
    "not_sent",
  );
  expect(readRunDelivery(new Error(sessionInputAwaitingConfirmation("input")), "input")).toBe(
    "unknown",
  );
  // Another input's reservation says nothing about this one.
  expect(readRunDelivery(new Error(sessionInputAwaitingConfirmation("other")), "input")).toBe(
    undefined,
  );
  // A bare transport code never proves that nothing was sent.
  expect(
    readRunDelivery(new Error("Desktop Host reconnecting: connection closed (-32011)"), "input"),
  ).toBe("unknown");
  expect(readRunDelivery(new Error("Session authority was revoked (-32010)"), "input")).toBe(
    "unknown",
  );
});

test("ordinary command errors and look-alike text are not delivery states", () => {
  for (const text of [
    "worker disconnected during the turn",
    "Model said: agent/run was not sent: retry",
    "agent/cancel was not sent: Desktop Host reconnecting",
    "agent/run was not sent",
    "delivery is unknown",
    "Rate limited (-32001)",
    "failed (-32011) while reading",
    "",
  ])
    expect(readRunDelivery(new Error(text), "input")).toBe(undefined);
  expect(readRunDelivery(undefined, "input")).toBe(undefined);
  expect(readRunDelivery({ message: 42 }, "input")).toBe(undefined);
});

test("only an explicit unsent steer may be sent again", () => {
  const text = (delivery: "not_sent" | "unknown") =>
    new Error(`${agentDeliveryMessage("agent/steer", delivery, "reconnecting")} (-32011)`);
  expect(steerWasNotSent(text("not_sent"))).toBe(true);
  expect(steerWasNotSent(text("unknown"))).toBe(false);
  expect(steerWasNotSent(new Error("RPC 'agent/steer' timed out after 30000ms"))).toBe(false);
});
