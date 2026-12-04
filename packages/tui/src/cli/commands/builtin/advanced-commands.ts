/**
 * Advanced / reserved slash commands
 */

import type { SlashCommand } from "../registry.js";

export const advancedCommands: SlashCommand[] = [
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
