import type { StreamEvent, ToolCall } from "../types.js";
import type { ToolRegistry } from "../tool-system/registry.js";
import { activity, browserOperation, journalActivity } from "../session/item-fold/browser.js";
import { redactEventForJournal } from "../session/item-fold/presentation.js";

/** One policy per run, captured before publication. Children have their own
 * registry and publish through this wrapper a second time with an agent id. */
export function browserDisplay(
  registry: ToolRegistry,
  visibility: NonNullable<ToolCall["uiVisibility"]>,
  scheduler: boolean,
) {
  // Retain policy through tombstones so a late reply is still redacted.
  const calls = new Map<
    string,
    { name: string; operation: NonNullable<ToolCall["browser"]>["operation"] }
  >();
  return (event: StreamEvent): StreamEvent => {
    if ("agentId" in event && event.agentId) return event;
    if (event.itemSource && event.itemSource.channel !== "native") return event;
    switch (event.type) {
      case "tool_use_start": {
        const { browser: _raw, uiVisibility: _hint, ...call } = event.toolCall;
        const op = browserOperation(call.toolName, call.args);
        if (!op || !registry.isBuiltinImplementation(call.toolName)) {
          calls.delete(call.id);
          return { ...event, toolCall: call };
        }
        delete call.serverName;
        const browser = activity(op);
        calls.set(call.id, { name: call.toolName, operation: op });
        return {
          ...event,
          toolCall: {
            ...call,
            ...(visibility === "hidden" ? { args: {} } : { browser }),
            uiVisibility: visibility,
          },
        };
      }
      case "tool_use_args_delta":
        if (calls.has(event.toolCallId)) return { ...event, args: {} };
        break;
      case "tool_result": {
        const result = event.result;
        const start = calls.get(result.id);
        // A truncated model step can emit an error without ever opening a
        // preview. The same registry check still applies to that lone result.
        const operation = start
          ? start.name === result.toolName
            ? start.operation
            : undefined
          : registry.isBuiltinImplementation(result.toolName)
            ? browserOperation(result.toolName, {})
            : undefined;
        if (!operation) {
          if (!result.browser && !result.uiVisibility) return event;
          const { browser: _raw, uiVisibility: _hint, ...ordinary } = result;
          return { ...event, result: ordinary };
        }
        const receipt = journalActivity(result.toolName, result.browser, result.isError);
        const browser = receipt ?? activity(operation, undefined, result.isError);
        if (visibility === "hidden") {
          // The scheduler's existing private live handoff still needs its original
          // receipt. The journal and live fold both withhold it.
          if (scheduler && browser.takeover && !result.sensitive && !result.withheld) {
            const { id, toolName } = result;
            return {
              ...event,
              result: { id, toolName, uiVisibility: visibility, result: result.result },
            };
          }
          return redactEventForJournal({
            ...event,
            result: { ...result, uiVisibility: visibility },
          });
        }
        if (result.withheld || result.sensitive)
          return redactEventForJournal({
            ...event,
            result: { ...result, browser, uiVisibility: visibility },
          });
        return {
          ...event,
          result: {
            ...result,
            uiVisibility: visibility,
            browser,
          },
        };
      }
      case "tool_summary":
        if (
          visibility === "hidden" &&
          calls.size &&
          (!event.toolCallIds || event.toolCallIds.some((id) => calls.has(id)))
        )
          return { ...event, summary: "" };
    }
    return event;
  };
}
