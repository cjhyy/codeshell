import { LEDGER_UPDATE_PREAMBLE } from "../context/context-ledger.js";
import type { Message, ToolDefinition } from "../types.js";
import { contextMessageMark } from "../session/context-messages.js";

// Snapshot and update messages can be retained across runs. Count the new
// contribution only on the first provider dispatch that actually carries it.
const countedEmissions = new WeakSet<Message>();
const encodedTextLength = (text: string) => JSON.stringify(text).length - 2;
const envelopeLength = JSON.stringify({ systemPrompt: "", tools: [], messages: [] }).length - 2;

/** Character accounting for the compact JSON logical input, independent of provider tokenization. */
export function measureRequestContext(
  systemPrompt: string,
  tools: readonly ToolDefinition[],
  messages: readonly Message[],
) {
  const sizes = {
    system: encodedTextLength(systemPrompt),
    tools: JSON.stringify(tools).length,
    messages: 0,
    ledger: 0,
    volatile: 0,
    other: 0,
  };
  const sections: Record<string, number> = Object.create(null);
  const added: Record<string, number> = Object.create(null);
  let newLedger = 0;
  const kinds = new Set<"snapshot" | "update">();
  let total = envelopeLength + sizes.system + sizes.tools + Math.max(0, messages.length - 1);
  for (const message of messages) {
    total += JSON.stringify(message).length;
    const content = message.content;
    const length =
      typeof content === "string" ? encodedTextLength(content) : JSON.stringify(content).length;
    const mark = contextMessageMark(message);
    if (mark?.kind !== "ledger") {
      const currentRun = mark?.kind === "hook-reminder" && mark.reminder.runContext === true;
      sizes[currentRun ? "volatile" : "messages"] += length;
      continue;
    }
    sizes.ledger += length;
    const fresh = mark.emission && !countedEmissions.has(message);
    if (fresh && mark.emission) {
      countedEmissions.add(message);
      kinds.add(mark.emission);
      newLedger += length;
    }
    const blocks =
      typeof content === "string"
        ? [content]
        : content.flatMap((part) =>
            part.type === "text" && typeof part.text === "string" ? [part.text] : [],
          );
    let remainder = length;
    function countSection(key: string, n: number) {
      sections[key] = (sections[key] ?? 0) + n;
      if (fresh) added[key] = (added[key] ?? 0) + n;
      remainder -= n;
    }
    for (const text of blocks) {
      // Only Engine-marked ledger messages reach here. Section content escapes
      // delimiter tags, so user prose cannot supply section names or boundaries.
      if (text.startsWith("<system-reminder>\n" + LEDGER_UPDATE_PREAMBLE + "\n")) {
        countSection("@update-preamble", encodedTextLength(LEDGER_UPDATE_PREAMBLE));
      }
      const tags =
        /^<context-section key="([\w.-]+)">\n[\s\S]*?^<\/context-section>|^<context-update section="([\w.-]+)">\n[\s\S]*?^<\/context-update>|^<context-section-removed key="([\w.-]+)"\s*\/>/gm;
      for (const match of text.matchAll(tags)) {
        const key = match[1] ?? match[2] ?? match[3]!;
        countSection(key, encodedTextLength(match[0]));
      }
    }
    countSection("@framing", remainder);
  }
  sizes.other = total - sizes.system - sizes.tools - sizes.messages - sizes.ledger - sizes.volatile;
  return { total, sizes, sections, newLedger, added, sync: [...kinds].join("+") || "none" };
}
