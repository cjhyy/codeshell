/** Kept apart from project-trust.ts: the root command must not load the terminal UI. */
export const TRUST_PROJECT_OPTION = [
  "--trust-project",
  "Use the project's own settings this time, without recording a decision",
] as const;
