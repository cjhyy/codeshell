import { protocolAdapterFor } from "../adapters/index.js";
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_OPTIONS,
  type ExternalRuntimeDescriptor,
  type BuiltinExternalRuntimeKind,
} from "./descriptor.js";

function builtin(
  id: BuiltinExternalRuntimeKind,
  displayName: string,
  protocol: ExternalRuntimeDescriptor["protocol"],
  command: string,
  args: readonly string[],
  capabilities: ExternalRuntimeDescriptor["capabilities"],
  models: ExternalRuntimeDescriptor["models"],
  browserAlternative: string,
): ExternalRuntimeDescriptor {
  return Object.freeze({
    id,
    displayName,
    delegationCli: command,
    browserAlternative,
    protocol,
    launch: Object.freeze({ command, args: Object.freeze(args) }),
    credentials: Object.freeze([]),
    modelSource: id === "codex" ? "runtime" : "static",
    // Every model each built-in CLI serves accepts images (Codex as
    // `localImage`, Claude Code as image blocks). Discovery still overrides it.
    modelVisionDefault: true,
    models: Object.freeze(models.map((model) => Object.freeze(model))),
    options: RUNTIME_OPTIONS,
    permissions: "host-mapped",
    nativeTools: "host-mapped",
    instructions: id === "codex" ? "developer-per-thread" : "system-per-turn",
    capabilities: Object.freeze(capabilities),
    // Protocol steer currently serves running Goal answers only.
    sessionOperations: Object.freeze({ append: false }),
  });
}

const builtins = Object.freeze([
  builtin(
    "codex",
    "Codex",
    "codex-app-server",
    "codex",
    ["app-server"],
    {
      toolResultImages: true,
      steer: true,
    },
    [
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", maxContextTokens: 500_000 },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", maxContextTokens: 272_000 },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", maxContextTokens: 500_000 },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", maxContextTokens: 500_000 },
      { id: "gpt-6-astra", label: "GPT-6 Astra", maxContextTokens: 272_000 },
      { id: "gpt-6-sol", label: "GPT-6 Sol", maxContextTokens: 272_000 },
      { id: "gpt-6-luna", label: "GPT-6 Luna", maxContextTokens: 272_000 },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", maxContextTokens: 272_000 },
      { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", maxContextTokens: 272_000 },
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", maxContextTokens: 272_000 },
    ],
    "the Codex desktop in-app-browser plugin",
  ),
  builtin(
    "claude-code",
    "Claude Code",
    "claude-stream-json",
    "claude",
    [],
    {
      toolResultImages: true,
      releaseIdle: true,
    },
    [
      { id: "opus", label: "Opus", supportsVision: true },
      { id: "sonnet", label: "Sonnet", supportsVision: true },
      { id: "haiku", label: "Haiku", supportsVision: true },
    ],
    "a separate browser MCP server",
  ),
]);

export function validateRuntimeImplementation(descriptor: ExternalRuntimeDescriptor): void {
  const adapter = protocolAdapterFor(descriptor.protocol);
  if (!adapter) throw new Error("Unsupported runtime protocol");
  for (const capability of RUNTIME_CAPABILITIES) {
    if (descriptor.capabilities[capability] && !adapter.capabilities[capability])
      throw new Error(`The runtime adapter does not implement ${capability}`);
  }
}

export function createExternalRuntimeRegistry(approved: readonly ExternalRuntimeDescriptor[] = []) {
  const descriptors = new Map<string, ExternalRuntimeDescriptor>();
  for (const descriptor of [...builtins, ...approved]) {
    validateRuntimeImplementation(descriptor);
    if (descriptors.has(descriptor.id)) throw new Error(`Duplicate runtime ID: ${descriptor.id}`);
    descriptors.set(descriptor.id, descriptor);
  }
  return Object.freeze({
    get: (id: string) => descriptors.get(id),
    list: () => Object.freeze([...descriptors.values()]),
  });
}

export const builtinExternalRuntimes = createExternalRuntimeRegistry();
