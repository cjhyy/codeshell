import { BUILTIN_EXTERNAL_RUNTIME_DESCRIPTORS } from "./builtin.js";
import type { ExternalRuntimeDescriptor, ExternalRuntimeId } from "./descriptor.js";

/**
 * The runtimes a host may start. Lookups accept an id or one of its aliases and
 * always answer with the descriptor's own id, so callers normalise stored data
 * by reading through the registry.
 */
export class ExternalRuntimeRegistry {
  private readonly byId = new Map<ExternalRuntimeId, ExternalRuntimeDescriptor>();
  private readonly idByName = new Map<string, ExternalRuntimeId>();

  constructor(descriptors: readonly ExternalRuntimeDescriptor[] = []) {
    for (const descriptor of descriptors) this.register(descriptor);
  }

  /** Add a runtime. A name already taken by another runtime is refused, never replaced. */
  register(descriptor: ExternalRuntimeDescriptor): void {
    for (const name of [descriptor.id, ...descriptor.aliases]) {
      const owner = this.idByName.get(name);
      if (owner !== undefined)
        throw new Error(
          `External runtime name "${name}" of "${descriptor.id}" is already used by "${owner}"`,
        );
    }
    this.byId.set(descriptor.id, descriptor);
    for (const name of [descriptor.id, ...descriptor.aliases])
      this.idByName.set(name, descriptor.id);
  }

  get(name: string): ExternalRuntimeDescriptor | undefined {
    const id = this.idByName.get(name);
    return id === undefined ? undefined : this.byId.get(id);
  }

  has(name: string): boolean {
    return this.idByName.has(name);
  }

  /** In registration order. */
  list(): readonly ExternalRuntimeDescriptor[] {
    return [...this.byId.values()];
  }
}

/** A registry holding the runtimes CodeShell ships with. */
export function createBuiltinExternalRuntimeRegistry(): ExternalRuntimeRegistry {
  return new ExternalRuntimeRegistry(BUILTIN_EXTERNAL_RUNTIME_DESCRIPTORS);
}
