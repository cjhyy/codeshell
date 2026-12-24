import type {
  BuiltinExternalRuntimeKind,
  ExternalRuntimeKind,
  RuntimeProtocol,
} from "@cjhyy/code-shell-core/browser/session";
import type { AcpProcessAdmission } from "../acp/host-execution.js";

export type { BuiltinExternalRuntimeKind, ExternalRuntimeKind, RuntimeProtocol };

export interface RuntimeDiscoveredModel {
  model: string;
  displayName: string;
  isDefault: boolean;
  supportsImages?: boolean;
}

export const RUNTIME_PROTOCOL_KIND = {
  "codex-app-server": "codex",
  "claude-stream-json": "claude-code",
  acp: "acp",
} as const satisfies Record<RuntimeProtocol, ExternalRuntimeKind>;

export const RUNTIME_CAPABILITIES = ["toolResultImages", "steer", "releaseIdle"] as const;
export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number];
export type RuntimeCapabilities = Readonly<Partial<Record<RuntimeCapability, boolean>>>;

export const RUNTIME_OPTIONS = ["model", "resume", "instructions", "plan"] as const;
export type RuntimeOption = (typeof RUNTIME_OPTIONS)[number];

export interface ExternalRuntimeDescriptor {
  readonly id: string;
  readonly displayName: string;
  /** Existing DriveAgent dialect, when this runtime integrates with it. */
  readonly delegationCli?: string;
  /** Built-in browser surface the Host bridge replaces, when applicable. */
  readonly browserAlternative?: string;
  readonly protocol: RuntimeProtocol;
  readonly launch: { readonly command: string; readonly args: readonly string[] };
  readonly minimumVersion?: string;
  readonly credentials: readonly string[];
  readonly modelSource: "static" | "runtime" | "none";
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly supportsVision?: boolean;
    readonly maxContextTokens?: number;
  }[];
  /**
   * Image input assumed for a model whose catalog row does not report it, such
   * as a model newer than the bundled list. Only built-in descriptors set this;
   * a user description cannot.
   */
  readonly modelVisionDefault?: boolean;
  readonly options: readonly RuntimeOption[];
  readonly permissions: "reviewed-bridge" | "host-mapped";
  readonly nativeTools: "disabled" | "host-mapped";
  readonly instructions: "developer-per-thread" | "system-per-turn" | "unsupported";
  readonly capabilities: RuntimeCapabilities;
  /** Host implementation flags. Never copied from a user description. */
  readonly sessionOperations?: { readonly append: boolean };
  /**
   * ACP only. The description asks the Host to offer interactive form
   * questions. It is a request for review, never a grant: the Host issues
   * `acpStructuredQuestions` only under an approval that recorded it.
   */
  readonly structuredQuestions?: true;
}

/** Only Host code supplies this to the session factory after local admission. */
export interface ExternalRuntimeAdmission {
  readonly descriptor: ExternalRuntimeDescriptor;
  readonly revision: string;
  readonly command: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly signal?: AbortSignal;
  readonly acpProcess?: AcpProcessAdmission;
  /** Explicit Host grant bound to this approved revision. Descriptions cannot set it. */
  readonly acpStructuredQuestions?: true;
  discoverModels?(accountCatalog?: boolean): Promise<readonly RuntimeDiscoveredModel[]>;
  assertCurrent(): void;
  /** A version fence for starting a process or thread. Running sessions keep their own authority checks. */
  assertLaunchCurrent?(): void;
}

const RUNTIME_ID = /^(?!claude$)[a-z][a-z0-9-]{0,62}$/;

export function isCanonicalRuntimeId(id: string): boolean {
  return RUNTIME_ID.test(id);
}

const COMMAND = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
export const RUNTIME_VERSION = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;
const CREDENTIAL: Partial<Record<RuntimeProtocol, string>> = {
  "codex-app-server": "OPENAI_API_KEY",
  "claude-stream-json": "ANTHROPIC_API_KEY",
};

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid ${field}`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 256 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new Error(`Invalid ${field}`);
  return value;
}

function array(value: unknown, field: string, max: number): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error(`Invalid ${field}`);
  return value;
}

export function parseExternalRuntimeDescriptor(value: unknown): ExternalRuntimeDescriptor {
  const raw = record(value, "descriptor");
  const id = text(raw.id, "id");
  if (!isCanonicalRuntimeId(id)) throw new Error("Invalid runtime ID");
  const protocol = raw.protocol;
  if (protocol !== "codex-app-server" && protocol !== "claude-stream-json" && protocol !== "acp")
    throw new Error("Unsupported runtime protocol");
  if (protocol === "acp" && id === "acp") throw new Error("Runtime ID acp is reserved");
  const launch = record(raw.launch, "launch");
  const command = text(launch.command, "launch.command");
  if (!COMMAND.test(command)) throw new Error("Use a bare executable name on the Host PATH");
  const args = array(launch.args, "launch.args", 16).map((arg) => text(arg, "launch.args"));
  // These two dialects reserve CLI options for the adapter's permission and
  // transport wiring. A descriptor can name the required protocol subcommand.
  if (
    protocol === "codex-app-server"
      ? args.length !== 1 || args[0] !== "app-server"
      : protocol === "claude-stream-json" && args.length !== 0
  )
    throw new Error("Unsupported launch arguments for this protocol");

  const minimumVersion =
    raw.minimumVersion === undefined ? undefined : text(raw.minimumVersion, "minimumVersion");
  if (minimumVersion && !RUNTIME_VERSION.test(minimumVersion))
    throw new Error("Invalid minimumVersion");
  const credentials = array(raw.credentials, "credentials", 1).map((name) => {
    if (typeof name !== "string" || name !== CREDENTIAL[protocol]) {
      throw new Error("Unsupported credential name");
    }
    return name;
  });
  const modelSource = raw.modelSource ?? "none";
  if (modelSource !== "static" && modelSource !== "runtime" && modelSource !== "none")
    throw new Error("Unknown model source");
  if (modelSource === "runtime" && protocol !== "codex-app-server")
    throw new Error("The protocol does not implement model discovery");
  if (protocol === "acp" && modelSource !== "none")
    throw new Error("ACP does not support explicit model selection");
  const models = array(raw.models, "models", 64).map((entry) => {
    const model = record(entry, "model");
    const id = text(model.id, "model.id");
    if (model.supportsVision !== undefined && typeof model.supportsVision !== "boolean")
      throw new Error("Invalid model.supportsVision");
    return Object.freeze({
      id,
      label: model.label === undefined ? id : text(model.label, "model.label"),
      ...(model.supportsVision === undefined ? {} : { supportsVision: model.supportsVision }),
    });
  });
  if (modelSource !== "static" && models.length)
    throw new Error("Model entries require a static source");
  if (new Set(models.map((model) => model.id)).size !== models.length)
    throw new Error("Duplicate model ID");
  const listedOptions = array(raw.options, "options", 32);
  const options = RUNTIME_OPTIONS.filter((option) => listedOptions.includes(option));
  if (protocol === "acp" && options.some((option) => option !== "resume"))
    throw new Error("ACP supports only the resume descriptor option");
  if ((modelSource !== "none") !== options.includes("model"))
    throw new Error("Model selection requires a declared source");
  const instructions =
    protocol === "codex-app-server"
      ? "developer-per-thread"
      : protocol === "claude-stream-json"
        ? "system-per-turn"
        : "unsupported";
  if (raw.instructions !== undefined && raw.instructions !== instructions)
    throw new Error("Unsupported instruction channel");
  if (
    (raw.permissions !== undefined && raw.permissions !== "reviewed-bridge") ||
    (raw.nativeTools !== undefined && raw.nativeTools !== "disabled")
  )
    throw new Error("User descriptions require reviewed bridge permissions");

  const capabilities: Partial<Record<RuntimeCapability, boolean>> = {};
  const declared = record(raw.capabilities ?? {}, "capabilities");
  for (const key of RUNTIME_CAPABILITIES) {
    if (declared[key] === undefined) continue;
    if (typeof declared[key] !== "boolean") throw new Error(`Invalid capability ${key}`);
    capabilities[key] = declared[key];
  }
  if (
    raw.structuredQuestions !== undefined &&
    raw.structuredQuestions !== true &&
    raw.structuredQuestions !== false
  )
    throw new Error("Invalid structuredQuestions");
  if (raw.structuredQuestions === true && protocol !== "acp")
    throw new Error("Structured questions are only described for ACP");
  return Object.freeze({
    id,
    protocol,
    displayName: text(raw.displayName, "displayName"),
    launch: Object.freeze({ command, args: Object.freeze(args) }),
    minimumVersion,
    credentials: Object.freeze(credentials),
    modelSource,
    models: Object.freeze(models),
    options: Object.freeze(options),
    permissions: "reviewed-bridge",
    nativeTools: "disabled",
    instructions,
    capabilities: Object.freeze(capabilities),
    ...(raw.structuredQuestions === true ? { structuredQuestions: true as const } : {}),
  });
}
