/**
 * What CodeShell needs to know about one external agent runtime, as data.
 *
 * A descriptor says who the runtime is, how it is launched, which wire protocol
 * it speaks and the upper bound of what it can do. It never describes the
 * protocol itself: event translation, approval routing, turn completion and
 * resume live in the protocol adapter the descriptor names. A runtime that
 * speaks a protocol CodeShell already has an adapter for is therefore added by
 * a descriptor alone.
 */

/** A runtime's identity. Persisted state stores this, never an alias. */
export type ExternalRuntimeId = string;

export interface ExternalRuntimeCapabilities {
  /**
   * Whether the runtime's model receives MCP `image` content from a tool
   * result. The host has no `llmConfig` to infer this from (the runtime picks
   * and calls its own model), so image tools fail closed without it.
   */
  toolResultImages: boolean;
}

export interface ExternalRuntimeDescriptor {
  id: ExternalRuntimeId;
  /** Other spellings found in stored data (`claude` for `claude-code`). */
  aliases: readonly string[];
  displayName: string;
  /** Name of the protocol adapter that drives this runtime. */
  protocol: string;
  launch: {
    /** Executable looked up on the launcher's PATH. */
    command: string;
    /** Arguments the protocol needs after `command`, before the adapter's own. */
    args: readonly string[];
  };
  /** Upper bound; an adapter may report less after its handshake, never more. */
  capabilities: ExternalRuntimeCapabilities;
}

const ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

function record(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${where} must be a string`);
  return value;
}

function texts(value: unknown, where: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
    throw new Error(`${where} must be an array of strings`);
  return Object.freeze([...(value as string[])]);
}

function identifier(value: unknown, where: string): string {
  const id = text(value, where);
  if (!ID_PATTERN.test(id))
    throw new Error(
      `${where} must be lowercase letters, digits and dashes, starting with a letter`,
    );
  return id;
}

/**
 * Validate one descriptor read from JSON. Unknown keys are ignored so a newer
 * descriptor still loads; a missing or mistyped known key is an error naming it.
 */
export function parseExternalRuntimeDescriptor(value: unknown): ExternalRuntimeDescriptor {
  const input = record(value, "descriptor");
  const id = identifier(input.id, "id");
  const launch = record(input.launch, "launch");
  const capabilities = record(input.capabilities ?? {}, "capabilities");
  if (
    capabilities.toolResultImages !== undefined &&
    typeof capabilities.toolResultImages !== "boolean"
  )
    throw new Error("capabilities.toolResultImages must be a boolean");
  return Object.freeze({
    id,
    aliases: Object.freeze(
      texts(input.aliases, "aliases").map((alias, index) => identifier(alias, `aliases[${index}]`)),
    ),
    displayName: text(input.displayName, "displayName"),
    protocol: text(input.protocol, "protocol"),
    launch: Object.freeze({
      command: text(launch.command, "launch.command"),
      args: texts(launch.args, "launch.args"),
    }),
    capabilities: Object.freeze({ toolResultImages: capabilities.toolResultImages === true }),
  });
}
