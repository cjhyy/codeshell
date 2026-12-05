import type {
  CommitProfileMemoryPromotionInput,
  PreviewProfileMemoryPromotionInput,
  ProfileMemoryPromotionResult,
  ProfileMemoryPromotionReview,
} from "../../shared/profile-memory-promotion.js";

interface Operations<Owner> {
  preview(
    owner: Owner,
    value: PreviewProfileMemoryPromotionInput,
    signal: AbortSignal,
  ): Promise<ProfileMemoryPromotionReview>;
  commit(
    owner: Owner,
    value: CommitProfileMemoryPromotionInput,
    signal: AbortSignal,
  ): Promise<ProfileMemoryPromotionResult>;
  clearOwner(owner: Owner): void;
}

/** A document may confirm only its latest preview, once, while its project remains authorized. */
export class ProfileMemoryPromotionFlow<Key, Owner> {
  private readonly pending = new Map<
    Key,
    {
      owner: Owner;
      controller: AbortController;
      committing: boolean;
      unlisten(): void;
    }
  >();

  constructor(
    private readonly allocateOwner: () => Owner,
    private readonly resolveProject: (cwd: string) => Promise<string>,
    private readonly operations: Operations<Owner>,
  ) {}

  clear(key: Key) {
    const generation = this.pending.get(key);
    if (!generation) return;
    this.pending.delete(key);
    generation.unlisten();
    generation.controller.abort();
    this.operations.clearOwner(generation.owner);
  }

  async preview(
    key: Key,
    input: PreviewProfileMemoryPromotionInput,
    document: AbortSignal,
    assertDocument: () => void,
  ) {
    document.throwIfAborted();
    this.clear(key);
    const onLeave = () => this.clear(key);
    const generation = {
      owner: this.allocateOwner(),
      controller: new AbortController(),
      committing: false,
      unlisten: () => document.removeEventListener("abort", onLeave),
    };
    this.pending.set(key, generation);
    document.addEventListener("abort", onLeave, { once: true });
    try {
      const cwd = await this.resolveProject(input.cwd);
      assertDocument();
      if (this.pending.get(key) !== generation) throw new Error("memory review was superseded");
      return await this.operations.preview(
        generation.owner,
        { ...input, cwd },
        generation.controller.signal,
      );
    } catch (error) {
      if (this.pending.get(key) === generation) this.clear(key);
      throw error;
    }
  }

  async commit(
    key: Key,
    input: CommitProfileMemoryPromotionInput,
    document: AbortSignal,
    assertDocument: () => void,
  ) {
    const generation = this.pending.get(key);
    if (generation?.committing) throw new Error("memory promotion review already in progress");
    if (generation) generation.committing = true;
    try {
      const cwd = await this.resolveProject(input.cwd);
      assertDocument();
      if (!generation || this.pending.get(key) !== generation)
        throw new Error("memory promotion review expired");
      return await this.operations.commit(
        generation.owner,
        { ...input, cwd },
        AbortSignal.any([document, generation.controller.signal]),
      );
    } finally {
      if (generation && this.pending.get(key) === generation) this.clear(key);
    }
  }
}
