import { randomUUID } from "node:crypto";
import { startMockProviderServer } from "./mock-provider-server.mjs";

/** The native Engine owns every tool call. This loopback model selects the next fixture action. */
export async function nativeBrowserInputFixture() {
  const turns = [];
  let script = [];
  let active;
  const model = await startMockProviderServer({
    scriptResponse: async (body) => {
      if (!Array.isArray(body.tools) || !body.tools.length) return { text: "Fixture summary" };
      if (!active) {
        const step = script.shift();
        if (!step) return { text: "Fixture ready" };
        active = { step, tools: [], results: [] };
        if (step.waitFor) await fetch(step.waitFor, { signal: AbortSignal.timeout(15000) });
      }
      if (active.pending) {
        const reply = body.messages.find(
          (message) => message.role === "tool" && message.tool_call_id === active.pending,
        );
        if (!reply) return { text: "Fixture summary" };
        const text =
          typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content);
        active.results.push(text);
        active.tools.push({ name: active.step.tools[active.tools.length].name, body: text });
        active.pending = undefined;
      }
      const tool = active.step.tools?.[active.tools.length];
      if (!tool) {
        const text = active.step.text;
        turns.push({ tools: active.tools });
        active = undefined;
        return { text };
      }
      const names = body.tools.map((entry) => entry.function?.name);
      if (
        !names.includes(tool.name) &&
        names.includes("ToolSearch") &&
        !active.discovered?.has(tool.name)
      ) {
        (active.discovered ??= new Set()).add(tool.name);
        return {
          toolCall: {
            id: "call_" + randomUUID(),
            toolName: "ToolSearch",
            args: { query: "select:" + tool.name },
          },
        };
      }
      const args = { ...tool.arguments };
      if (tool.refFrom) {
        const matches = [
          ...active.results[tool.refFrom.call].matchAll(/\[ref=([^\]]+)\] \S+ "([^"]*)"/g),
        ];
        const elements = matches.filter((match) => match[2] === tool.refFrom.name);
        if (elements.length !== 1)
          throw new Error("Native browser observation lost the expected reference");
        args.ref = elements[0][1];
      }
      active.pending = "call_" + randomUUID();
      return { toolCall: { id: active.pending, toolName: tool.name, args } };
    },
  });
  return {
    model,
    script: async (steps) => {
      script = [...steps];
    },
    invocations: async () => turns,
  };
}
