/** Detect an AskUser-style approval and pull its option labels + optionsOnly. */
export function extractAskUserOptions(
  args: Record<string, unknown> | undefined,
): { options: string[]; optionsOnly: boolean } | undefined {
  if (!args) return undefined;
  const opts = args.options;
  if (Array.isArray(opts)) {
    const labels = opts
      .map((o) => (typeof o === "string" ? o : (o as { label?: string })?.label))
      .filter((l): l is string => typeof l === "string");
    if (labels.length) return { options: labels, optionsOnly: args.optionsOnly === true };
  }
  return undefined;
}

/** The labels a model question marks as recommended, in option order. */
export function recommendedAskLabels(args: Record<string, unknown> | undefined): string[] {
  return Array.isArray(args?.options)
    ? args.options.flatMap((o) =>
        o && typeof o === "object" && (o as { recommended?: unknown }).recommended === true
          ? typeof (o as { label?: unknown }).label === "string"
            ? [(o as { label: string }).label]
            : []
          : [],
      )
    : [];
}

/** The recommended label(s) a timed-out model question defaults to (mirrors Core). */
export function recommendedAskAnswer(
  args: Record<string, unknown> | undefined,
): string | undefined {
  const labels = recommendedAskLabels(args);
  if (labels.length === 0) return undefined;
  return args?.multiSelect === true ? labels.join(", ") : labels[0];
}
