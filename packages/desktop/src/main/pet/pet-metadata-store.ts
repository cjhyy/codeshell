import { assertClientSessionId } from "@cjhyy/code-shell-core/browser/session";
import { readBoundedJson } from "./bounded-json-store.js";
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
    try {
      const parsed = (await readBoundedJson(this.filePath, 16 * 1024)) as
        | Partial<LocalPetMetadata>
        | undefined;
      if (
        parsed?.version === 1 &&
        parsed.owner === "local-user" &&
        parsed.petId === "local-pet" &&
        typeof parsed.petSessionId === "string" &&
        parsed.petSessionId.startsWith("pet-") &&
        typeof parsed.createdAt === "number"
      ) {
        assertClientSessionId(parsed.petSessionId);
        return parsed as LocalPetMetadata;
      }
      throw new Error("invalid local pet metadata");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        await rename(this.filePath, `${this.filePath}.corrupt-${randomUUID()}`).catch(() => {});
      }
    }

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
