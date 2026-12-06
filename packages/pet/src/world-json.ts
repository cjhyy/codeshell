/** Size after escaping model-visible delimiters, for a single run's world. */
export const MAX_RUNTIME_CONTEXT_LENGTH = 32_768;

/** Encode host data without allowing it to close the model-facing wrapper. */
export function serializePetWorldJson(value: unknown): string | undefined {
  return JSON.stringify(value)?.replaceAll("<", "\\u003c");
}

/** Read either a structured Host object or a legacy JSON string. */
export function readPetWorldContext(
  value: unknown,
  maximum: number,
): Readonly<Record<string, unknown>> | undefined {
  const isObject = (item: unknown): item is Record<string, unknown> =>
    item !== null && typeof item === "object" && !Array.isArray(item);
  try {
    const json =
      typeof value === "string"
        ? value
        : isObject(value)
          ? serializePetWorldJson(value)
          : undefined;
    if (json === undefined || json.length > maximum) return undefined;
    const parsed: unknown = JSON.parse(json);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
