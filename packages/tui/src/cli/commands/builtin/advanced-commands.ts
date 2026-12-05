/**
 * Advanced / reserved slash commands
 */

import type { SlashCommand } from "../registry.js";

export const advancedCommands: SlashCommand[] = [
  {
    name: "/vim",
    description: "Toggle Vim editing in the terminal composer",
    usage: "/vim [on|off]",
    execute: (arg, ctx) => {
      if (!ctx.vimInput) {
        ctx.addStatus("Vim editing requires an interactive composer.");
        return;
      }
      const option = arg.trim();
      if (option && option !== "on" && option !== "off") {
        ctx.addStatus("Usage: /vim [on|off]");
        return;
      }
      const enabled = option ? option === "on" : !ctx.vimInput.enabled;
      ctx.vimInput.set(enabled);
      ctx.addStatus(
        enabled
          ? "Vim editing enabled. Esc enters Normal mode. Press i to return to Insert."
          : "Vim editing disabled.",
      );
    },
  },
  {
    name: "/voice",
    description: "Dictate into the draft using the default microphone",
    usage: "/voice [seconds (1–60)|cancel]",
    execute: (arg, ctx) => {
      if (ctx.voiceInput) return ctx.voiceInput(arg, ctx.addStatus);
      ctx.addStatus("Voice input requires an interactive composer.");
    },
  },
];
