/** App-server async questions are agentMessage items, not server requests.
 * Map only structured questions to the same presentation as requestUserInput.
 * Never infer an actionable prompt (or a default answer) from Markdown. */
export function asyncQuestions(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 16) return;
  const questions: {
    id: string;
    question: string;
    options?: { label: string; description: string }[];
  }[] = [];
  for (const [index, row] of raw.entries()) {
    if (!row || typeof row.title !== "string" || !row.title.trim() || row.title.length > 8192)
      return;
    if (
      row.options != null &&
      (!Array.isArray(row.options) ||
        row.options.length > 32 ||
        !row.options.every((s: unknown) => typeof s === "string" && s.trim() && s.length <= 2048))
    )
      return;
    questions.push({
      id: String(index + 1),
      question: row.title as string,
      options: (row.options as string[] | null | undefined)?.map((label) => ({
        label,
        description: "",
      })),
    });
  }
  return questions;
}
