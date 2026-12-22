import { statSync } from "node:fs";
import { homedir } from "node:os";
import {
  builtinExternalRuntimes,
  RUNTIME_PROTOCOL_KIND,
  runtimeModelDiscovery,
  type ExternalRuntimeDescriptor,
  type RuntimeDiscoveredModel,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  EXTERNAL_RUNTIME_FALLBACK_CONTEXT_TOKENS,
  externalRuntimeModelKey,
  isBuiltinRuntimeId,
  localExternalRuntimeModelKey,
  type ExternalRuntimeModelEntry,
} from "../shared/external-runtime-models.js";
import { probeExternalRuntimes } from "./external-runtime-availability.js";
import type { RuntimeModelSnapshots } from "./external-runtime-model-snapshot.js";
import { dlog } from "./desktop-logger.js";

const CACHE_TTL_MS = 5 * 60 * 1000;

interface ModelCache {
  key: string;
  entries: ExternalRuntimeModelEntry[];
  expiresAt: number;
  pending?: Promise<ExternalRuntimeModelEntry[]>;
  controller: AbortController;
  vision?: ReadonlyMap<string, boolean | undefined>;
}

interface ExternalRuntimeModelServiceOptions {
  isEnabled: () => boolean;
  probe?: typeof probeExternalRuntimes;
  discover?: NonNullable<ReturnType<typeof runtimeModelDiscovery>>["discover"];
  now?: () => number;
  revision?: () => string;
  /** A discovery changed what the catalog reports. Presentation reads re-query. */
  onDiscovered?: () => void;
  /** Lists saved by earlier discoveries, preferred to the bundled list until a new one lands. */
  snapshots?: RuntimeModelSnapshots;
}

export function runtimeFileRevision(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return undefined;
  }
}

export function runtimeModelEntries(
  descriptor: ExternalRuntimeDescriptor,
  discovered?: readonly RuntimeDiscoveredModel[],
): ExternalRuntimeModelEntry[] {
  const { id, displayName, protocol, options, models, modelSource } = descriptor;
  const local = !isBuiltinRuntimeId(id);
  const visionDefault = descriptor.modelVisionDefault === true;
  const rows = discovered
    ? [...discovered]
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
        .map(({ model, displayName, supportsImages }) => ({
          id: model,
          label: displayName,
          supportsVision:
            supportsImages ??
            models.find(({ id }) => id === model)?.supportsVision ??
            visionDefault,
          maxContextTokens: models.find(({ id }) => id === model)?.maxContextTokens,
        }))
    : modelSource === "none"
      ? [{ id: "", label: "", supportsVision: false, maxContextTokens: undefined }]
      : models.map((model) => ({
          ...model,
          supportsVision: model.supportsVision ?? visionDefault,
        }));
  return rows.map((model) => ({
    key: local
      ? localExternalRuntimeModelKey(protocol, id, model.id)
      : externalRuntimeModelKey(id, model.id),
    label: model.label ? `${displayName} · ${model.label}` : displayName,
    provider: id,
    providerLabel: displayName,
    kind: RUNTIME_PROTOCOL_KIND[protocol],
    maxContextTokens: model.maxContextTokens ?? EXTERNAL_RUNTIME_FALLBACK_CONTEXT_TOKENS,
    supportsVision: model.supportsVision === true,
    ...(descriptor.permissions === "reviewed-bridge"
      ? {
          permissionModes: options.includes("plan")
            ? (["plan", "default"] as const)
            : (["default"] as const),
          supportsGoal: false,
        }
      : {}),
    ...(local ? { runtimeId: id } : {}),
  }));
}

/** Discovery is owned by the protocol adapter and shared across windows. */
export class ExternalRuntimeModelService {
  private readonly active = new Map<string, ModelCache>();

  invalidate(): void {
    for (const cache of this.active.values()) cache.controller.abort();
    this.active.clear();
  }

  constructor(private readonly options: ExternalRuntimeModelServiceOptions) {}

  private key(
    descriptor: ExternalRuntimeDescriptor,
    command: string,
    searchPath: string | undefined,
  ) {
    const config = runtimeModelDiscovery(descriptor)?.configuration(homedir(), process.env);
    return JSON.stringify([
      searchPath,
      command,
      runtimeFileRevision(command),
      config,
      config && runtimeFileRevision(config),
      this.options.revision?.(),
    ]);
  }

  modelSupportsVision(
    model: string,
    searchPath = process.env.PATH,
    runtimeId?: string,
  ): boolean | undefined {
    if (!this.options.isEnabled()) return;
    for (const [id, cache] of this.active) {
      if (runtimeId !== undefined && runtimeId !== id) continue;
      const descriptor = builtinExternalRuntimes.get(id)!;
      const command = (this.options.probe ?? probeExternalRuntimes)(searchPath).find(
        ({ kind }) => kind === id,
      )?.path;
      if (command && cache.key === this.key(descriptor, command, searchPath))
        return cache.vision?.get(model);
    }
  }

  /**
   * The last successful discovery for this binary and PATH, or undefined when
   * none has completed. Never starts a CLI.
   */
  discoveredEntries(
    descriptor: ExternalRuntimeDescriptor,
    command: string,
    searchPath: string | undefined,
  ): readonly ExternalRuntimeModelEntry[] | undefined {
    if (!this.options.isEnabled()) return;
    const cache = this.active.get(descriptor.id);
    if (!cache?.vision || cache.controller.signal.aborted) return;
    return cache.key === this.key(descriptor, command, searchPath) ? cache.entries : undefined;
  }

  /** Start discovery in the background, sharing the cache and its expiry. */
  warm(
    descriptor: ExternalRuntimeDescriptor,
    command: string,
    searchPath: string | undefined,
  ): void {
    if (!this.options.isEnabled()) return;
    void this.entries(descriptor, command, searchPath, false).catch(() => undefined);
  }

  async list(searchPath = process.env.PATH, presentationOnly = false): Promise<ExternalRuntimeModelEntry[]> {
    if (!this.options.isEnabled()) {
      this.invalidate();
      return [];
    }
    const probed = (this.options.probe ?? probeExternalRuntimes)(searchPath);
    for (const [id, cache] of this.active) {
      if (!probed.some(({ path, kind }) => path && kind === id)) {
        cache.controller.abort();
        this.active.delete(id);
      }
    }
    const rows = await Promise.all(
      probed.flatMap(({ kind, path }) => {
        const descriptor = builtinExternalRuntimes.get(kind);
        return descriptor && path ? [this.entries(descriptor, path, searchPath, presentationOnly)] : [];
      }),
    );
    return !this.options.isEnabled() || rows.some((entry) => entry === undefined)
      ? []
      : rows.flatMap((entry) => entry ?? []);
  }

  /** What can be shown without a CLI: the last saved list, else the bundled one. */
  private knownEntries(descriptor: ExternalRuntimeDescriptor): ExternalRuntimeModelEntry[] {
    return runtimeModelEntries(descriptor, this.options.snapshots?.read(descriptor.id));
  }

  private async entries(
    descriptor: ExternalRuntimeDescriptor,
    command: string,
    searchPath: string | undefined,
    presentationOnly: boolean,
  ): Promise<ExternalRuntimeModelEntry[] | undefined> {
    const discovery = runtimeModelDiscovery(descriptor);
    if (!discovery) return runtimeModelEntries(descriptor);
    const { id } = descriptor;
    const key = this.key(descriptor, command, searchPath);
    let cache = this.active.get(id);
    if (presentationOnly)
      return cache?.key === key && !cache.controller.signal.aborted
        ? cache.entries
        : this.knownEntries(descriptor);
    if (cache?.key !== key) {
      cache?.controller.abort();
      cache = {
        key,
        entries: this.knownEntries(descriptor),
        expiresAt: 0,
        controller: new AbortController(),
      };
      this.active.set(id, cache);
    }
    const current = cache;
    const now = this.options.now ?? Date.now;
    const { signal } = current.controller;
    if (!current.pending && now() >= current.expiresAt) {
      current.pending = Promise.resolve().then(async () => {
        try {
          const models = await (this.options.discover ?? discovery.discover)({
            command,
            env: { ...process.env, PATH: searchPath },
            cwd: homedir(),
            signal,
          });
          if (!signal.aborted) {
            const entries = runtimeModelEntries(descriptor, models);
            const changed =
              !current.vision || JSON.stringify(entries) !== JSON.stringify(current.entries);
            current.entries = entries;
            current.vision = new Map(
              models.map(({ model, supportsImages }) => [model, supportsImages]),
            );
            this.options.snapshots?.write(id, models);
            if (changed) this.options.onDiscovered?.();
          }
        } catch (error) {
          dlog("external-runtime", "models.discovery_failed", {
            error: error instanceof Error ? error.name : "unknown",
          });
        } finally {
          current.expiresAt = now() + CACHE_TTL_MS;
          current.pending = undefined;
        }
        return current.entries;
      });
    }
    const result = await (current.pending ?? current.entries);
    if (this.active.get(id) !== current) return undefined;
    if (this.options.isEnabled() && this.key(descriptor, command, searchPath) === key)
      return result;
    current.controller.abort();
    this.active.delete(id);
    return undefined;
  }
}
