import { assertClientSessionId } from "@cjhyy/code-shell-core/browser/session";
import { readState } from "./bounded-json-store.js";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface LocalPetMetadata {
  version: 1;
  owner: "local-user";
  petId: "local-pet";
  petSessionId: string;
  createdAt: number;
}

function storedMetadata(value: unknown): LocalPetMetadata | undefined {
  const metadata = value as Partial<LocalPetMetadata> | null;
  if (
    metadata?.version !== 1 ||
    metadata.owner !== "local-user" ||
    metadata.petId !== "local-pet" ||
    typeof metadata.petSessionId !== "string" ||
    !metadata.petSessionId.startsWith("pet-") ||
    typeof metadata.createdAt !== "number"
  )
    return undefined;
  try {
    assertClientSessionId(metadata.petSessionId);
  } catch {
    return undefined;
  }
  return metadata as LocalPetMetadata;
}

/** Which Session is Mimi's. Only a missing file creates one: a new id abandons the old chat. */
export class PetMetadataStore {
  private current: Promise<LocalPetMetadata> | null = null;

  constructor(
    private readonly filePath: string,
    private readonly options: {
      now?: () => number;
      createSessionId?: () => string;
    } = {},
  ) {}

  ensure(): Promise<LocalPetMetadata> {
    if (this.current) return this.current;
    const attempt = this.loadOrCreate();
    this.current = attempt;
    void attempt.catch(() => {
      // A transient disk error must be retryable on the next ensure(). Keep
      // newer concurrent attempts intact if one was started meanwhile.
      if (this.current === attempt) this.current = null;
    });
    return attempt;
  }

  private async loadOrCreate(): Promise<LocalPetMetadata> {
    const stored = await readState(this.filePath, {
      maxBytes: 16 * 1024,
      version: 1,
      holds: "Mimi's identity",
      parse: storedMetadata,
    });
    if (stored) return stored;

    const metadata: LocalPetMetadata = {
      version: 1,
      owner: "local-user",
      petId: "local-pet",
      petSessionId: this.options.createSessionId?.() ?? `pet-${randomUUID()}`,
      createdAt: (this.options.now ?? Date.now)(),
    };
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, this.filePath);
      return metadata;
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
