const MAX_ASK_USER_ANSWERS = 32;
const MAX_MESSAGE_LENGTH = 512 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedOptionalEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

function isAnswerRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_ASK_USER_ANSWERS &&
    entries.every(
      ([question, answer]) =>
        question.length <= MAX_MESSAGE_LENGTH &&
        boundedOptionalEmptyString(answer, MAX_MESSAGE_LENGTH),
    )
  );
}

export function isRoomApprovalDecision(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.behavior === "allow") {
    return (
      Object.keys(value).every((k) =>
        ["behavior", "answer", "answers", "updatedInput"].includes(k),
      ) &&
      (value.answer === undefined ||
        boundedOptionalEmptyString(value.answer, MAX_MESSAGE_LENGTH)) &&
      (value.answers === undefined || isAnswerRecord(value.answers)) &&
      (value.updatedInput === undefined || isRecord(value.updatedInput))
    );
  }
  return (
    value.behavior === "deny" &&
    Object.keys(value).every((k) => k === "behavior" || k === "message") &&
    boundedOptionalEmptyString(value.message, MAX_MESSAGE_LENGTH)
  );
}
