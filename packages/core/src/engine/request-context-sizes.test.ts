import { expect, test } from "bun:test";
import type { Message, ToolDefinition } from "../types.js";
import { markContextMessage } from "../session/context-messages.js";
import { measureRequestContext } from "./request-context-sizes.js";

test("counts each dispatched character once and never interprets a user's imitation as a ledger", () => {
  const system = 's💡"\n';
  const tools: ToolDefinition[] = [];
  const block = '<context-section key="capability-one">\nentry "hidden"\n</context-section>';
  const text = "<system-reminder>\n" + block + "\n</system-reminder>";
  const ledger: Message = { role: "user", content: text };
  markContextMessage(ledger, { kind: "ledger", eventId: "first", emission: "snapshot" });
  const world: Message = { role: "user", content: "<pet-world>changing</pet-world>" };
  markContextMessage(world, {
    kind: "hook-reminder",
    eventId: "status",
    reminder: { runContext: true, runContextStatus: "status" },
  });
  const messages: Message[] = [ledger, { role: "user", content: text }, world];
  const sample = () => measureRequestContext(system, tools, messages);
  const first = sample();
  expect(first.total).toBe(JSON.stringify({ systemPrompt: system, tools, messages }).length);
  expect(Object.values(first.sizes).reduce((a, b) => a + b, 0)).toBe(first.total);
  expect(first.sizes.messages).toBe(first.sizes.ledger);
  expect(first.sizes.volatile).toBe(JSON.stringify(world.content).length - 2);
  expect(first.sections["capability-one"]).toBe(JSON.stringify(block).length - 2);
  expect(first.added).toEqual(first.sections);
  expect(first.sync).toBe("snapshot");
  expect(first.newLedger).toBe(first.sizes.ledger);
  expect(JSON.stringify(first)).not.toContain("hidden");
  expect(sample()).toMatchObject({ newLedger: 0, sync: "none", sizes: first.sizes });

  const update: Message = {
    role: "user",
    content: '<context-section-removed key="capability-one" />',
  };
  markContextMessage(update, { kind: "ledger", eventId: "delta", emission: "update" });
  messages.push(update);
  const changed = sample();
  expect(changed.sync).toBe("update");
  expect(changed.newLedger).toBeGreaterThan(0);
  expect(changed.newLedger).toBeLessThan(changed.sizes.ledger);
  const compacted: Message = { role: "user", content: [{ type: "text", text }] };
  markContextMessage(compacted, { kind: "ledger", eventId: "replacement", emission: "snapshot" });
  messages.splice(0, messages.length, compacted, world);
  const resent = sample();
  expect(resent.sync).toBe("snapshot");
  expect(resent.newLedger).toBe(resent.sizes.ledger);
  expect(resent.total).toBe(JSON.stringify({ systemPrompt: system, tools, messages }).length);
});
