import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  acpIsolationUnavailable,
  builtinExternalRuntimes,
  createExternalRuntimeRegistry,
  runtimeModelDiscovery,
  parseExternalRuntimeDescriptor,
  RUNTIME_PROTOCOL_KIND,
  RUNTIME_VERSION,
  validateRuntimeImplementation,
  type AcpHostExecution,
  type AcpHostInvocation,
  type ExternalRuntimeAdmission,
  type ExternalRuntimeDescriptor,
  type RuntimeDiscoveredModel,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { findOnPath } from "../../main/external-runtime-availability.js";
import type { AcpIsolationState, HostAcpExecution } from "./acp-seatbelt-execution.js";
import {
  fileRuntimeModelSnapshots,
  type RuntimeModelSnapshots,
} from "../../main/external-runtime-model-snapshot.js";
import {
  ExternalRuntimeModelService,
  runtimeFileRevision,
  runtimeModelEntries,
} from "../../main/external-runtime-model-service.js";

import {
  isBuiltinRuntimeId,
  parseExternalRuntimeModelKey,
  type ExternalRuntimeModelEntry,
} from "../../shared/external-runtime-models.js";

import type { RuntimeAvailability } from "../../shared/runtime-settings.js";
import type { WorkspaceVersionCheck, WorkspaceVersionChoice } from "../../shared/workspace-runtime-version.js";
import {
  ExternalRuntimeVersions,
  probeRuntimeVersion,
  runtimeAdmissionVersionKey,
  runtimeWorkspaceIdentity,
  type RuntimeWorkspaceIdentity,
  VERSION_TIMEOUT_MS,
} from "./external-runtime-versions.js";

function presentationRevision(approval: Approval): string {
  return createHash("sha256").update(approval.nonce).digest("hex");
}

const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 128;
const SOURCE_FILE = /^[a-zA-Z0-9_-]{1,96}\.json$/;

interface Review {
  readonly source: string;
  readonly identity: string;
  readonly id: string;
  readonly digest: string;
}

interface Approval extends Review {
  readonly nonce: string;
  /** Written only when the reviewed description asked for it at approval time. */
  readonly structuredQuestions?: true;
}

/** Per-description state of the opt-in ACP structured question grant. */
export type StructuredQuestionGrant = "approval-required" | "granted";

/** Host-only additions; a plain Coding contract keeps the original behavior. */
type DirectoryAcpExecution = AcpHostExecution &
  Partial<Pick<HostAcpExecution, "unavailable" | "assertLaunchable" | "state" | "verify">>;

interface Candidate {
  readonly descriptor: ExternalRuntimeDescriptor;
  readonly review: Review;
  readonly state: "pending" | "approved" | "changed";
  readonly approval?: Approval;
}

function approvalRevoked() {
  return Object.assign(new Error("External runtime approval has changed or was revoked"), {
    code: "EXTERNAL_RUNTIME_APPROVAL_REVOKED",
  });
}

type DirectoryIssue = {
  readonly source: string;
  readonly state: "invalid";
  readonly reason: string;
};

function identity(info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function directoryAt(root: string, name: string) {
  const base = realpathSync(root);
  const directory = join(base, name);
  const info = lstatSync(directory, { bigint: true });
  if (!info.isDirectory() || realpathSync(directory) !== directory)
    throw new Error("Invalid runtime directory");
  return { directory, info };
}

function boundedFile(directory: string, source: string) {
  const path = join(directory, source);
  const before = lstatSync(path, { bigint: true });
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > BigInt(MAX_BYTES) ||
    realpathSync(path) !== path
  )
    throw new Error("Invalid or oversized runtime file");
  // O_NONBLOCK prevents opening a FIFO substituted after the lstat from
  // blocking the Host. The opened handle is checked before reading any bytes.
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || identity(opened) !== identity(before))
      throw new Error("Runtime file changed while opening");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const read = readSync(fd, buffer, offset, buffer.byteLength - offset, offset);
      if (!read) break;
      offset += read;
    }
    const after = lstatSync(path, { bigint: true });
    if (
      offset > MAX_BYTES ||
      identity(fstatSync(fd, { bigint: true })) !== identity(opened) ||
      identity(after) !== identity(opened) ||
      !after.isFile() ||
      realpathSync(path) !== path
    )
      throw new Error("Runtime file changed while reading");
    return { bytes: buffer.subarray(0, offset), identity: identity(opened) };
  } finally {
    closeSync(fd);
  }
}

function sameReview(a: Review, b: Review) {
  return (
    a.source === b.source && a.id === b.id && a.digest === b.digest && a.identity === b.identity
  );
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Malformed runtime JSON");
  }
}

function structuredQuestionGrant(candidate: Candidate): StructuredQuestionGrant | undefined {
  const { descriptor, state, approval } = candidate;
  if (descriptor.protocol !== "acp" || !descriptor.structuredQuestions) return undefined;
  // An approval that predates the declaration never acquires the capability.
  return state === "approved" && approval?.structuredQuestions === true
    ? "granted"
    : "approval-required";
}

function versionBelow(version: string, minimum: string) {
  const actual = version.split(".").map(Number);
  const required = minimum.split(".").map(Number);
  const difference = actual.findIndex((value, index) => value !== required[index]);
  return difference >= 0 && actual[difference] < required[difference];
}

/** Machine-local data owned by the Desktop Host. Discovery never executes a descriptor. */
export class ExternalRuntimeDirectory {
  private readonly versions = new ExternalRuntimeVersions(MAX_ENTRIES, () =>
    this.onWorkspaceVersionChanged?.(),
  );
  private readonly workspaceVersionSigningKey = randomBytes(32);
  private readonly approvals = new Map<string, { review: Review; controller: AbortController }>();
  private readonly localModels = new Map<
    string,
    {
      expires: number;
      models: Promise<readonly RuntimeDiscoveredModel[]>;
      controller: AbortController;
    }
  >();
  private modelGeneration = 0;
  private readonly modelSnapshots: RuntimeModelSnapshots;
  readonly models: ExternalRuntimeModelService = new ExternalRuntimeModelService({
    snapshots: {
      read: (id) => this.modelSnapshots.read(id),
      write: (id, models) => this.modelSnapshots.write(id, models),
    },
    isEnabled: () => true,
    onDiscovered: () => this.onWorkspaceVersionChanged?.(),
    probe: (path) => this.probeBuiltins(path),
    revision: () => {
      const { candidates } = this.scan();
      return JSON.stringify(
        candidates
          .filter(({ state }) => state === "approved")
          .map(({ review, approval }) => [review.id, review.digest, approval!.nonce]),
      );
    },
  });

  constructor(
    private readonly root: string,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly acpExecution?: DirectoryAcpExecution,
    private readonly onWorkspaceVersionChanged?: () => void,
  ) {
    if (!isAbsolute(root)) throw new Error("External runtime data root must be absolute");
    this.modelSnapshots = fileRuntimeModelSnapshots(
      join(root, "cache", "external-runtime-models.json"),
    );
  }

  resolveBuiltin(id: string, searchPath = this.environment.PATH) {
    const descriptor = builtinExternalRuntimes.get(id);
    if (descriptor)
      return { descriptor, command: findOnPath(descriptor.launch.command, searchPath) };
  }

  probeBuiltins(searchPath = this.environment.PATH) {
    return builtinExternalRuntimes.list().flatMap(({ id }) => {
      if (!isBuiltinRuntimeId(id)) return [];
      const { descriptor, command } = this.resolveBuiltin(id, searchPath)!;
      return [{ kind: id, binary: descriptor.launch.command, path: command }];
    });
  }

  invalidateModels(): void {
    this.modelGeneration++;
    this.models.invalidate();
    for (const entry of this.localModels.values()) entry.controller.abort();
    this.localModels.clear();
  }

  /**
   * A selected row is presentation only and never waits on a CLI. A built-in
   * runtime answers from its last discovery; without one it starts discovery in
   * the background and announces the catalog change when it lands.
   */
  modelPresentation(
    key: string,
    searchPath: string,
    includeLocal: boolean,
    workspaceCwd?: string,
  ): ExternalRuntimeModelEntry[] {
    const workspace = workspaceCwd ? runtimeWorkspaceIdentity(workspaceCwd) : undefined;
    const parsed = parseExternalRuntimeModelKey(key);
    if (!parsed) return [];
    const local =
      parsed.runtimeId && includeLocal
        ? this.scan().candidates.find((entry) => entry.descriptor.id === parsed.runtimeId)
        : undefined;
    const presentation = local && this.localModelPresentation(local, workspace);
    const builtin = parsed.runtimeId ? undefined : this.resolveBuiltin(parsed.kind, searchPath);
    const descriptor = presentation ? local?.descriptor : builtin?.command ? builtin.descriptor : undefined;
    if (!descriptor || RUNTIME_PROTOCOL_KIND[descriptor.protocol] !== parsed.kind) return [];
    if (!presentation && builtin?.command) {
      const discovered = this.models.discoveredEntries(descriptor, builtin.command, searchPath);
      const row = discovered?.find((entry) => entry.key === key);
      if (row) return [{ ...row, presentationRevision: descriptor.id }];
      if (!discovered) this.models.warm(descriptor, builtin.command, searchPath);
    }
    const known = runtimeModelEntries(descriptor).find((row) => row.key === key);
    const fallback = descriptor.modelSource === "runtime" && parsed.model
      ? runtimeModelEntries(descriptor, [
          { model: parsed.model, displayName: parsed.model, isDefault: false },
        ])[0]
      : undefined;
    const row = known ?? fallback;
    if (!row || row.key !== key) return [];
    return [{
      ...row,
      ...(presentation ?? { presentationRevision: descriptor.id }),
    }];
  }

  async modelEntries(
    searchPath: string,
    includeLocal: boolean,
    workspaceCwd?: string,
    discoverInWorkspace = false,
    presentationOnly = false,
  ) {
    const workspace = workspaceCwd ? runtimeWorkspaceIdentity(workspaceCwd) : undefined;
    const generation = this.modelGeneration;
    const builtins = this.models.list(searchPath, presentationOnly);
    const local = includeLocal
      ? this.scan().candidates.filter((entry) => this.isSelectable(entry, workspace))
      : [];
    const entries = await Promise.all(
      local.map(async (candidate) => {
        const { descriptor, approval } = candidate;
        if (descriptor.modelSource !== "runtime") return runtimeModelEntries(descriptor);
        try {
          const scopedCwd =
            discoverInWorkspace && workspace && !this.isSelectable(candidate)
              ? workspace.cwd
              : undefined;
          if (presentationOnly)
            return this.cachedLocalModelEntries(descriptor, approval!.nonce, scopedCwd ?? homedir());
          const admission = await this.admit(descriptor.id, scopedCwd ?? homedir(), undefined, !scopedCwd);
          if (admission.revision !== approval!.nonce || generation !== this.modelGeneration)
            return [];
          const models = await admission.discoverModels!();
          return runtimeModelEntries(descriptor, models);
        } catch {
          // A changed approval, failed protocol, or absent model list gives no choices.
          return [];
        }
      }),
    );
    const builtinEntries = await builtins;
    if (generation !== this.modelGeneration) return [];
    const builtinsWithRevision = builtinEntries.map((row) => ({
      ...row,
      presentationRevision: row.provider,
    }));
    if (!local.length) return builtinsWithRevision;
    const currentWorkspace = workspaceCwd ? runtimeWorkspaceIdentity(workspaceCwd) : undefined;
    if (
      workspace && (currentWorkspace?.cwd !== workspace.cwd ||
        currentWorkspace.dev !== workspace.dev || currentWorkspace.ino !== workspace.ino)
    ) return builtinsWithRevision;
    const current = new Map(this.scan().candidates.map((candidate) => [candidate.approval?.nonce, candidate]));
    return [
      ...builtinsWithRevision,
      ...entries.flatMap((rows, index) => {
        const candidate = current.get(local[index].approval!.nonce);
        const presentation = candidate && this.localModelPresentation(candidate, workspace);
        return presentation ? rows.map((row) => ({ ...row, ...presentation })) : [];
      }),
    ];
  }

  private localSearchPath(): string {
    return (this.environment.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  }

  private readApproval(source: string): Approval | undefined {
    try {
      const { directory } = directoryAt(this.root, "external-runtime-approvals");
      const approval = parseJson(boundedFile(directory, source).bytes) as Partial<Approval> | null;
      if (
        approval?.source === source &&
        typeof approval.id === "string" &&
        typeof approval.identity === "string" &&
        /^[a-f0-9]{64}$/.test(approval.digest ?? "") &&
        /^[a-f0-9-]{36}$/.test(approval.nonce ?? "") &&
        (approval.structuredQuestions === undefined || approval.structuredQuestions === true)
      )
        return approval as Approval;
    } catch {
      // Unreadable or malformed local state grants nothing.
    }
  }

  private scan() {
    const snapshot = this.readDirectory();
    const approved = new Map(
      snapshot.candidates
        .filter((candidate) => candidate.state === "approved")
        .map((candidate) => [candidate.approval!.nonce, candidate.review]),
    );
    for (const [revision, { review, controller }] of this.approvals) {
      const current = approved.get(revision);
      if (!current || !sameReview(review, current)) {
        this.approvals.delete(revision);
        controller.abort(approvalRevoked());
      }
    }
    return snapshot;
  }

  private readDirectory() {
    const candidates: Candidate[] = [];
    const issues: DirectoryIssue[] = [];
    let directory: string;
    let original: BigIntStats;
    try {
      ({ directory, info: original } = directoryAt(this.root, "external-runtimes"));
    } catch (error) {
      if (!isMissing(error))
        issues.push({ source: "", state: "invalid", reason: "Invalid descriptor directory" });
      return { candidates, issues };
    }
    const files: string[] = [];
    try {
      const stream = opendirSync(directory);
      try {
        for (let count = 0; ; count++) {
          const file = stream.readSync();
          if (!file) break;
          if (count >= MAX_ENTRIES) throw new Error("Too many descriptor directory entries");
          if (SOURCE_FILE.test(file.name)) files.push(file.name);
        }
      } finally {
        stream.closeSync();
      }
      for (const source of files.sort()) {
        try {
          const file = boundedFile(directory, source);
          const digest = createHash("sha256").update(file.bytes).digest("hex");
          const descriptor = parseExternalRuntimeDescriptor(parseJson(file.bytes));
          const review = Object.freeze({
            source,
            id: descriptor.id,
            digest,
            identity: file.identity,
          });
          const approval = this.readApproval(source);
          const state = !approval
            ? "pending"
            : sameReview(review, approval)
              ? "approved"
              : "changed";
          candidates.push({ descriptor, review, state, approval });
        } catch (error) {
          issues.push({
            source,
            state: "invalid",
            reason:
              error instanceof Error && !("code" in error)
                ? error.message
                : "Unable to read runtime descriptor",
          });
        }
      }
      const current = directoryAt(this.root, "external-runtimes");
      if (current.directory !== directory || identity(current.info) !== identity(original))
        throw new Error("Descriptor directory changed during discovery");
    } catch (error) {
      return {
        candidates: [],
        issues: [
          {
            source: "",
            state: "invalid" as const,
            reason:
              error instanceof Error && !("code" in error)
                ? error.message
                : "Unable to scan descriptors",
          },
        ],
      };
    }

    const counts = new Map<string, number>();
    for (const { descriptor } of candidates)
      counts.set(descriptor.id, (counts.get(descriptor.id) ?? 0) + 1);
    const eligible = candidates.filter(({ descriptor, review }) => {
      try {
        if (builtinExternalRuntimes.get(descriptor.id) || counts.get(descriptor.id)! > 1)
          throw new Error("Conflicting runtime ID");
        validateRuntimeImplementation(descriptor);
        return true;
      } catch (error) {
        issues.push({ source: review.source, state: "invalid", reason: (error as Error).message });
        return false;
      }
    });
    return { candidates: eligible, issues };
  }

  /** Local review shows the exact immutable description and the review key. */
  inspect() {
    const { candidates, issues } = this.scan();
    return Object.freeze([
      ...candidates.map((candidate) => {
        const { review, descriptor, state, approval } = candidate;
        const blocked = this.launchBlock(descriptor);
        return Object.freeze({
          review,
          descriptor,
          state,
          approvalRevision: approval && presentationRevision(approval),
          readiness: this.readiness(candidate),
          ...(descriptor.protocol === "acp" ? { isolation: this.isolationState() } : {}),
          ...(descriptor.structuredQuestions
            ? { structuredQuestions: structuredQuestionGrant(candidate) }
            : {}),
          ...(blocked ? { launchBlocked: Object.freeze({ code: blocked.code, reason: blocked.message }) } : {}),
        });
      }),
      ...issues.map((issue) => Object.freeze(issue)),
    ]);
  }

  private isolationState(): AcpIsolationState | "absent" {
    if (!this.acpExecution) return "absent";
    return this.acpExecution.state?.() ?? "unverified";
  }

  /** Run the Host's fixed isolation self-check; it never runs a described program. */
  async verifyAcpIsolation(): Promise<void> {
    if (!this.acpExecution) throw acpIsolationUnavailable();
    await this.acpExecution.verify?.();
  }

  private launchBlock(descriptor: ExternalRuntimeDescriptor) {
    if (descriptor.protocol !== "acp") return undefined;
    if (!this.acpExecution) return acpIsolationUnavailable();
    const closed = this.acpExecution.unavailable?.();
    if (closed) return Object.assign(new Error(closed.message), { code: closed.code });
    if (descriptor.minimumVersion && !this.acpExecution.probeVersion) {
      return Object.assign(new Error("The ACP Host boundary cannot run an isolated version probe"), {
        code: "EXTERNAL_RUNTIME_ACP_VERSION_PROBE_UNAVAILABLE" as const,
      });
    }
  }

  private acpLaunchable(command: string) {
    try {
      this.acpExecution?.assertLaunchable?.(realpathSync(command));
      return true;
    } catch {
      return false;
    }
  }

  private executableIdentity(path: string) {
    try {
      const command = realpathSync(path);
      return JSON.stringify([command, identity(lstatSync(command, { bigint: true }))]);
    } catch {
      return undefined;
    }
  }

  private versionKey(candidate: Candidate, executable: string, searchPath: string) {
    return JSON.stringify([searchPath, executable, candidate.review, candidate.approval?.nonce]);
  }

  private runtimeEnvironment(searchPath: string, home?: string) {
    return Object.freeze({
      PATH: searchPath,
      ...(home && {
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
      }),
      ...(process.platform === "win32" ? { SystemRoot: this.environment.SystemRoot } : {}),
    });
  }

  private readiness(candidate: Candidate, workspace?: RuntimeWorkspaceIdentity): {
    availability: RuntimeAvailability;
    executable?: string;
    version?: string;
    workspaceVersionExpiresAt?: number;
  } {
    const { descriptor } = candidate;
    const blocked = this.launchBlock(descriptor);
    const searchPath = this.localSearchPath();
    const command = findOnPath(descriptor.launch.command, searchPath);
    const executable = command && this.executableIdentity(command);
    // The review token stays bound to the same executable while the boundary is closed.
    if (blocked)
      return {
        availability:
          blocked.code === "EXTERNAL_RUNTIME_ACP_VERSION_PROBE_UNAVAILABLE"
            ? "acp-version-probe"
            : "acp-isolation",
        ...(executable ? { executable } : {}),
      };
    if (descriptor.credentials.length) return { availability: "credentials" };
    if (!command || !executable) return { availability: "executable-missing" };
    if (descriptor.protocol === "acp" && !this.acpLaunchable(command))
      return { availability: "acp-launch-unsupported", executable };
    if (!descriptor.minimumVersion) return { availability: "eligible", executable };
    const versionKey = this.versionKey(candidate, executable, searchPath);
    const scoped = workspace && this.versions.workspaceObservation(runtimeAdmissionVersionKey(
      versionKey,
      descriptor.protocol === "acp" ? realpathSync(command) : command,
      workspace,
      this.runtimeEnvironment(searchPath),
    ));
    const settings = this.versions.settingsObservation(versionKey);
    // Only fresh qualification can override Settings. A known low workspace
    // stays filtered until that same invocation observes a newer version.
    const now = Date.now();
    const useWorkspace = scoped && (
      scoped.version === null ||
      versionBelow(scoped.version, descriptor.minimumVersion) ||
      scoped.expires > now
    );
    const settingsVersion = settings?.version;
    const result = useWorkspace ? scoped.version : settingsVersion;
    if (result === undefined) return { availability: "version-unchecked", executable };
    if (result === null) return {
      availability: "version-unknown",
      executable,
      version: useWorkspace ? undefined : settings?.lastKnown,
    };
    const eligible = !versionBelow(result, descriptor.minimumVersion);
    // The presentation expires only if the workspace temporarily lifts a Settings block.
    const settingsBlocked = settingsVersion === null ||
      (settingsVersion !== undefined && versionBelow(settingsVersion, descriptor.minimumVersion));
    return {
      availability: eligible ? "eligible" : "version-too-old",
      version: result,
      executable,
      workspaceVersionExpiresAt: eligible && useWorkspace && settingsBlocked ? scoped.expires : undefined,
    };
  }

  private localModelPresentation(candidate: Candidate, workspace?: RuntimeWorkspaceIdentity) {
    if (candidate.state !== "approved") return;
    const { availability, workspaceVersionExpiresAt } = this.readiness(candidate, workspace);
    if (availability !== "eligible" && availability !== "version-unchecked") return;
    return {
      presentationRevision: presentationRevision(candidate.approval!),
      ...(workspaceVersionExpiresAt === undefined ? {} : { workspaceVersionExpiresAt }),
    };
  }

  /** Capability reads never probe or warm the model discovery cache. */
  sessionDescriptor(key: string, cwd?: string) {
    const parsed = parseExternalRuntimeModelKey(key);
    if (!parsed) return;
    if (!parsed.runtimeId) return builtinExternalRuntimes.get(parsed.kind);
    const candidate = this.approvedCandidate(parsed.runtimeId);
    if (RUNTIME_PROTOCOL_KIND[candidate.descriptor.protocol] !== parsed.kind ||
        !this.isSelectable(candidate, cwd ? runtimeWorkspaceIdentity(cwd) : undefined)) return;
    return candidate.descriptor;
  }

  private isSelectable(candidate: Candidate, workspace?: RuntimeWorkspaceIdentity) {
    return this.localModelPresentation(candidate, workspace) !== undefined;
  }

  private approvedCandidate(id: string) {
    const approved = this.scan().candidates.filter((entry) => entry.state === "approved");
    const descriptor = createExternalRuntimeRegistry(approved.map((entry) => entry.descriptor)).get(id);
    const candidate = approved.find((entry) => entry.descriptor === descriptor);
    if (!candidate)
      throw new Error(`External runtime is unknown, invalid or awaiting local approval: ${id}`);
    return candidate;
  }

  /** Recheck review identity for a cold receipt without resolving or running any executable. */
  approvedRuntime(id: string) {
    const { descriptor, approval } = this.approvedCandidate(id);
    return { descriptor, revision: approval!.nonce };
  }

  /** The settings UI can hand back the exact review key; this method is not exposed over RPC. */
  approve(review: Review, expectedRevision?: string | null) {
    const candidate = this.scan().candidates.find((entry) => sameReview(review, entry.review));
    if (!candidate || (expectedRevision !== undefined &&
      (candidate.approval ? presentationRevision(candidate.approval) : null) !== expectedRevision))
      throw new Error("Runtime description or approval changed; review the current description");
    if (
      candidate.state === "approved" &&
      structuredQuestionGrant(candidate) !== "approval-required"
    )
      return;
    const root = realpathSync(this.root);
    const expected = join(root, "external-runtime-approvals");
    mkdirSync(expected, { recursive: true, mode: 0o700 });
    const { directory } = directoryAt(root, "external-runtime-approvals");
    const target = join(directory, candidate.review.source);
    const nonce = randomUUID();
    const temp = join(directory, `.${nonce}.tmp`);
    try {
      const grant = candidate.descriptor.structuredQuestions ? { structuredQuestions: true } : {};
      writeFileSync(temp, JSON.stringify({ ...candidate.review, nonce, ...grant }), {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(temp, target);
      this.invalidateModels();
      this.scan();
    } finally {
      rmSync(temp, { force: true });
    }
  }

  revoke(source: string, expectedRevision?: string) {
    if (!SOURCE_FILE.test(source)) throw new Error("Invalid runtime descriptor source");
    if (expectedRevision !== undefined) {
      const approval = this.readApproval(source);
      if (!approval || presentationRevision(approval) !== expectedRevision) throw approvalRevoked();
    }
    try {
      const { directory } = directoryAt(this.root, "external-runtime-approvals");
      rmSync(join(directory, source), { force: true });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.invalidateModels();
    for (const [revision, { review, controller }] of this.approvals) {
      if (review.source !== source) continue;
      this.approvals.delete(revision);
      controller.abort(approvalRevoked());
    }
  }

  private workspaceVersionChoicesFor(scope: string) {
    return this.scan().candidates.flatMap((candidate) => {
      const { descriptor, state } = candidate;
      if (state !== "approved" || !descriptor.minimumVersion || descriptor.modelSource === "none") return [];
      const { executable } = this.readiness(candidate);
      if (!executable) return [];
      const token = createHmac("sha256", this.workspaceVersionSigningKey)
        .update(JSON.stringify([scope, this.versionKey(candidate, executable, this.localSearchPath())]))
        .digest("hex");
      const choice: WorkspaceVersionChoice = {
        token, label: descriptor.displayName, minimumVersion: descriptor.minimumVersion,
      };
      return [{ candidate, executable, choice }];
    });
  }

  workspaceVersionChoices(scope: string): WorkspaceVersionChoice[] {
    return this.workspaceVersionChoicesFor(scope).map(({ choice }) => choice);
  }

  async checkWorkspaceVersion(
    scope: string,
    token: string,
    cwd: string,
    signal: AbortSignal,
    assertWorkspace: () => Promise<void>,
  ): Promise<WorkspaceVersionCheck> {
    await assertWorkspace();
    signal.throwIfAborted();
    const selected = this.workspaceVersionChoicesFor(scope).find(({ choice }) => choice.token === token);
    if (!selected) throw new Error("External runtime version check is stale");
    const { probe, workspaceVersionKey, assertInvocation } = this.prepareInvocation(selected.candidate, cwd, {
      signal, executable: selected.executable,
    });
    const belowMinimum = (version: string) => versionBelow(version, selected.choice.minimumVersion);
    const version = await this.versions.checkWorkspace(workspaceVersionKey, async () => {
      const observed = await probe();
      await assertWorkspace();
      assertInvocation();
      return observed;
    }, belowMinimum);
    if (version === undefined) return { status: "failed" };
    if (version === null) return { status: "version-unknown" };
    return { status: belowMinimum(version) ? "version-too-old" : "eligible", version };
  }

  private prepareInvocation(
    candidate: Candidate,
    cwd: string,
    check?: { home?: string; signal: AbortSignal; executable: string },
  ) {
    const { descriptor } = candidate;
    const blocked = this.launchBlock(descriptor);
    if (blocked) throw blocked;
    const revision = candidate.approval!.nonce;
    let generation = this.approvals.get(revision);
    if (!generation) {
      generation = { review: candidate.review, controller: new AbortController() };
      this.approvals.set(revision, generation);
    }
    const signal = check ? AbortSignal.any([generation.controller.signal, check.signal]) : generation.controller.signal;
    const assertCurrent = () => {
      signal.throwIfAborted();
      const current = this.scan().candidates.find((entry) => entry.descriptor.id === descriptor.id);
      signal.throwIfAborted();
      if (
        current?.state !== "approved" ||
        current.approval?.nonce !== revision ||
        !sameReview(current.review, candidate.review)
      )
        throw approvalRevoked();
    };

    // Credentials require a separately authorized Host source. No current
    // locally described runtime gets a credential grant from this directory.
    if (descriptor.credentials.length)
      throw new Error("Runtime credential authorization is unavailable");
    const searchPath = this.localSearchPath();
    const executable = findOnPath(descriptor.launch.command, searchPath);
    if (!executable) throw new Error(`Runtime executable is not installed: ${descriptor.displayName}`);
    const execution = descriptor.protocol === "acp" ? this.acpExecution! : undefined;
    const command = execution ? realpathSync(executable) : executable;
    if (execution) this.acpExecution!.assertLaunchable?.(command);
    const workspace = runtimeWorkspaceIdentity(cwd);
    const canonicalCwd = workspace.cwd;
    const executableKey = this.executableIdentity(executable);
    if (!executableKey || (check && executableKey !== check.executable)) throw approvalRevoked();
    const environment = this.runtimeEnvironment(searchPath, check?.home);
    const assertInvocation = () => {
      assertCurrent();
      if (
        this.localSearchPath() !== searchPath ||
        findOnPath(descriptor.launch.command, searchPath) !== executable ||
        this.executableIdentity(executable) !== executableKey
      )
        throw new Error("Runtime executable changed after preflight");
      const current = runtimeWorkspaceIdentity(cwd);
      if (current.cwd !== canonicalCwd || current.ino !== workspace.ino || current.dev !== workspace.dev)
        throw new Error(
          execution
            ? "ACP authorized workspace changed after preflight"
            : "Runtime working directory changed after preflight",
        );
    };
    const invocation = Object.freeze({ command, args: descriptor.launch.args, cwd: canonicalCwd, environment, signal });
    const versionKey = this.versionKey(candidate, executableKey, searchPath);
    const probe = async () => {
      assertInvocation();
      const version = execution
        ? await this.probeAcpVersion(execution, invocation)
        : await probeRuntimeVersion(invocation);
      assertInvocation();
      return typeof version === "string" && !RUNTIME_VERSION.test(version) ? null : version;
    };
    assertInvocation();
    return {
      versionKey, probe, assertInvocation, invocation, execution, revision,
      workspaceVersionKey: runtimeAdmissionVersionKey(versionKey, command, workspace, environment),
    };
  }

  async admit(
    id: string,
    cwd: string,
    validate?: (descriptor: ExternalRuntimeDescriptor) => void,
    accountCatalog = false,
    check?: { home: string; signal: AbortSignal; executable: string; assertCurrent(): void },
  ): Promise<ExternalRuntimeAdmission> {
    const candidate = this.approvedCandidate(id);
    const { descriptor } = candidate;
    validate?.(descriptor);
    const { versionKey, probe, assertInvocation, invocation, execution, revision, workspaceVersionKey } =
      this.prepareInvocation(candidate, cwd, check);
    const { command, environment, signal, cwd: canonicalCwd } = invocation;
    const minimumVersion = descriptor.minimumVersion;
    let assertLaunchCurrent: (() => void) | undefined;
    if (minimumVersion) {
      const belowMinimum = (version: string) => versionBelow(version, minimumVersion);
      const requireVersion = (version: string | null | undefined) => {
        if (!version) throw new Error(`Could not verify ${descriptor.displayName}'s version`);
        if (belowMinimum(version))
          throw new Error(`Upgrade ${descriptor.displayName} to ${minimumVersion} or newer`);
      };
      if (check) {
        const version = await this.versions.check(versionKey, async () => {
          const observed = await probe();
          check.assertCurrent();
          return observed;
        });
        assertInvocation();
        requireVersion(version);
      } else {
        const verification = this.versions.prepareAdmission(workspaceVersionKey, probe, belowMinimum);
        const measured = await verification.version;
        assertInvocation();
        requireVersion(measured);
        assertLaunchCurrent = () => {
          const blocked = verification.blockingVersion();
          if (blocked !== undefined) requireVersion(blocked);
        };
        assertLaunchCurrent();
      }
    }
    const assertBeforeLaunch = () => {
      assertInvocation();
      assertLaunchCurrent?.();
    };
    return Object.freeze({
      descriptor,
      revision,
      command,
      environment,
      signal,
      assertCurrent: assertInvocation,
      assertLaunchCurrent,
      ...(execution && structuredQuestionGrant(candidate) === "granted"
        ? { acpStructuredQuestions: true as const }
        : {}),
      ...(execution && {
        acpProcess: Object.freeze({
          cwd: canonicalCwd,
          // A fact about the Host boundary for this launch, never the agent's report.
          ...(execution.connectivity ? { connectivity: execution.connectivity } : {}),
          async open() {
            assertBeforeLaunch();
            const transport = await execution.open(invocation);
            try {
              assertBeforeLaunch();
              return transport;
            } catch (error) {
              await transport.close();
              throw error;
            }
          },
        }),
      }),
      ...(descriptor.modelSource === "runtime"
        ? {
            discoverModels: (account = accountCatalog) =>
              this.discoverLocalModels({
                command,
                cwd: account ? homedir() : canonicalCwd,
                environment,
                descriptor,
                revision,
                signal,
                assertCurrent: assertBeforeLaunch,
              }),
          }
        : {}),
    });
  }

  private async probeAcpVersion(execution: AcpHostExecution, invocation: AcpHostInvocation) {
    const signal = AbortSignal.any([invocation.signal, AbortSignal.timeout(VERSION_TIMEOUT_MS)]);
    const stopped = Promise.withResolvers<undefined>();
    const onAbort = () => stopped.resolve(undefined);
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([
        execution.probeVersion!(Object.freeze({
          ...invocation,
          args: Object.freeze(["--version"]),
          signal,
        })),
        stopped.promise,
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private localDiscoveryKey(
    { descriptor, command, cwd, environment, revision }:
      Pick<ExternalRuntimeAdmission, "descriptor" | "command" | "environment" | "revision"> & { cwd: string },
  ) {
    const discovery = runtimeModelDiscovery(descriptor)!;
    return JSON.stringify([
      revision,
      cwd,
      command,
      runtimeFileRevision(command),
      environment.PATH,
      runtimeFileRevision(discovery.configuration(cwd, environment)),
    ]);
  }

  private async cachedLocalModelEntries(descriptor: ExternalRuntimeDescriptor, revision: string, cwd: string) {
    const searchPath = this.localSearchPath();
    const command = findOnPath(descriptor.launch.command, searchPath);
    if (!command) return [];
    const key = () => this.localDiscoveryKey({
      descriptor, revision, cwd, command, environment: this.runtimeEnvironment(searchPath),
    });
    const original = key();
    const entry = this.localModels.get(original);
    if (!entry || entry.expires <= Date.now()) return [];
    const models = await entry.models;
    return this.localModels.get(original) === entry && !entry.controller.signal.aborted &&
      key() === original
      ? runtimeModelEntries(descriptor, models)
      : [];
  }

  private async discoverLocalModels(
    options: ExternalRuntimeAdmission & { cwd: string; signal: AbortSignal },
  ): Promise<readonly RuntimeDiscoveredModel[]> {
    options.assertCurrent();
    const { command, cwd, descriptor, environment, signal } = options;
    const discovery = runtimeModelDiscovery(descriptor)!;
    const key = () => this.localDiscoveryKey(options);
    const original = key();
    const now = Date.now();
    let entry = this.localModels.get(original);
    if (!entry || entry.expires <= now) {
      entry?.controller.abort();
      const controller = new AbortController();
      const models = discovery
        .discover({
          command,
          cwd,
          args: descriptor.launch.args,
          env: environment,
          signal: AbortSignal.any([signal, controller.signal]),
        })
        .catch((error) => {
          if (this.localModels.get(original)?.models === models) this.localModels.delete(original);
          throw error;
        });
      entry = { models, expires: now + 30_000, controller };
      this.localModels.set(original, entry);
      if (this.localModels.size > 32) {
        const oldest = this.localModels.keys().next().value!;
        this.localModels.get(oldest)?.controller.abort();
        this.localModels.delete(oldest);
      }
    }
    const models = await entry.models.catch((error) => {
      options.assertCurrent();
      throw error;
    });
    options.assertCurrent();
    entry.controller.signal.throwIfAborted();
    if (key() !== original) throw new Error("Runtime model configuration changed during discovery");
    return models;
  }
}
