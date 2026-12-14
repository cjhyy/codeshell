export function questionAnswerTooLong(
  answer: string,
  maxAnswerLength: number | undefined,
): boolean {
  return maxAnswerLength !== undefined && answer.length > maxAnswerLength;
}

/** The card submits labels in selection order, with ASCII comma-space between selections. */
export function validStructuredQuestionAnswer(
  answer: string,
  { maxAnswerLength, options, multiSelect }: Record<string, unknown>,
): boolean {
  if (
    typeof maxAnswerLength !== "number" ||
    !Number.isSafeInteger(maxAnswerLength) ||
    !answer.trim() ||
    questionAnswerTooLong(answer, maxAnswerLength)
  )
    return false;
  if (!Array.isArray(options)) return true;
  const labels = new Set(options.map((option) => option?.label));
  const selected = multiSelect === true ? answer.split(", ") : [answer];
  return new Set(selected).size === selected.length && selected.every((label) => labels.has(label));
}
