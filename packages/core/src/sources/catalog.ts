/** 全局数据源目录：codeShellHome()/sources.json。读不懂的条目跳过不用、写回时原样保留，原子写。 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../logging/logger.js";
import { keepDamagedFile } from "../utils/damaged-file.js";
import { codeShellHome } from "../utils/paths.js";
import { mutateJsonFile } from "../utils/file-mutex.js";
import { SourceDefinitionSchema, type SourceDefinition } from "./types.js";
import { linkSourceView } from "./link-view.js";
import { collectionConfig, CollectionConfigSchema } from "./collection.js";

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_CATALOG_SOURCES = 1_000;
const MAX_SOURCE_DEFINITION_BYTES = 1024 * 1024;

export function sourceCatalogPath(): string {
  return join(codeShellHome(), "sources.json");
}

/** `unread` receives the rows left out of the result, so that a write can keep them. */
function parseCatalog(rawText: string, unread: unknown[] = []): SourceDefinition[] {
  if (Buffer.byteLength(rawText, "utf8") > MAX_CATALOG_BYTES) return [];
  try {
    const raw = JSON.parse(rawText) as {
      version?: number;
      sources?: unknown[];
    };
    if (raw.version !== 1 || !Array.isArray(raw.sources)) return [];

    const sources = new Map<string, SourceDefinition>();
    for (const entry of raw.sources.slice(0, MAX_CATALOG_SOURCES)) {
      const parsed = SourceDefinitionSchema.safeParse(entry);
      if (parsed.success) {
        try {
          if (parsed.data.kind === "link") linkSourceView(parsed.data);
          if (parsed.data.kind === "collection") collectionConfig(parsed.data);
        } catch {
          unread.push(entry);
          continue;
        }
        let encoded: string;
        try {
          encoded = JSON.stringify(parsed.data);
        } catch {
          unread.push(entry);
          continue;
        }
        if (Buffer.byteLength(encoded, "utf8") <= MAX_SOURCE_DEFINITION_BYTES) {
          sources.set(parsed.data.id, parsed.data);
        } else unread.push(entry);
      } else {
        unread.push(entry);
        logger.warn("sources.catalog_entry_invalid", {
          cat: "sources",
          entry: JSON.stringify(entry).slice(0, 200),
        });
      }
    }
    return [...sources.values()];
  } catch (error) {
    logger.warn("sources.catalog_unreadable", {
      cat: "sources",
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function load(): SourceDefinition[] {
  const path = sourceCatalogPath();
  if (!existsSync(path)) return [];
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_CATALOG_BYTES) return [];
    return parseCatalog(readFileSync(path, "utf-8"));
  } catch {
    return [];
  }
}

function mutateCatalog(
  mutation: (current: SourceDefinition[]) => SourceDefinition[],
  guardedId?: string | string[],
  beforeCommit?: () => void,
): void {
  const path = sourceCatalogPath();
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(directory, 0o700);
  const unread: unknown[] = [];
  mutateJsonFile<SourceDefinition[]>(path, {
    parse: (raw) => {
      if (raw === undefined) return [];
      let value: { version?: unknown; sources?: unknown } | null;
      try {
        value = JSON.parse(raw);
      } catch {
        throw keepDamagedFile(path, "it is not valid JSON");
      }
      if (typeof value?.version === "number" && value.version > 1)
        throw new Error(`${path} was written by a newer version and was left unchanged`);
      if (value?.version !== 1 || !Array.isArray(value.sources))
        throw keepDamagedFile(path, "it does not contain a list of sources");
      if (value.sources.length > MAX_CATALOG_SOURCES) throw new Error("source catalog is full");
      // A CAS must never interpret damaged/ambiguous existing metadata as a new id.
      if (guardedId) {
        for (const id of typeof guardedId === "string" ? [guardedId] : guardedId) {
          const matches = value.sources.filter(
            (item: unknown) =>
              item && typeof item === "object" && (item as { id?: unknown }).id === id,
          );
          if (matches.length > 1) throw new Error("Ambiguous collection identity");
          if (matches.length) {
            const current = SourceDefinitionSchema.parse(matches[0]);
            if (current.kind === "collection") collectionConfig(current);
            if (current.kind === "link") linkSourceView(current);
            if (Buffer.byteLength(JSON.stringify(current)) > MAX_SOURCE_DEFINITION_BYTES)
              throw new Error("Existing source definition exceeds its size limit");
          }
        }
      }
      return parseCatalog(raw, unread);
    },
    serialize: (known) => {
      const sources = [...unread, ...known];
      if (sources.length > MAX_CATALOG_SOURCES) throw new Error("source catalog is full");
      const raw = `${JSON.stringify({ version: 1, sources }, null, 2)}\n`;
      if (Buffer.byteLength(raw) > MAX_CATALOG_BYTES) throw new Error("Source catalog is full");
      return raw;
    },
    mutation: (current) => {
      const value = mutation(current);
      beforeCommit?.();
      return { value };
    },
    mode: 0o600,
    maxBytes: MAX_CATALOG_BYTES,
  });
}

export function listSourceDefinitions(): SourceDefinition[] {
  return load().sort((a, b) => a.id.localeCompare(b.id));
}

export function readSourceDefinition(id: string): SourceDefinition | undefined {
  return load().find((source) => source.id === id);
}

/** Batch create-only write. Existing definitions, including disabled ones, remain untouched. */
export function insertSourceDefinitionsIfAbsent(
  definitions: SourceDefinition[],
  beforeCommit?: () => void,
): SourceDefinition[] {
  if (!Array.isArray(definitions) || definitions.length > 100)
    throw new Error("Invalid source batch");
  if (!definitions.length) return [];
  const parsed = definitions.map((definition) => {
    const source = SourceDefinitionSchema.parse(definition);
    if (source.kind === "link") linkSourceView(source);
    if (source.kind === "collection") throw new Error("Collections require their revision API");
    if (Buffer.byteLength(JSON.stringify(source)) > MAX_SOURCE_DEFINITION_BYTES)
      throw new Error("source definition exceeds the size limit");
    return source;
  });
  if (new Set(parsed.map((source) => source.id)).size !== parsed.length)
    throw new Error("Duplicate source identities");
  let inserted: SourceDefinition[] = [];
  mutateCatalog(
    (current) => {
      const ids = new Set(current.map((source) => source.id));
      inserted = parsed.filter((source) => !ids.has(source.id));
      if (current.length + inserted.length > MAX_CATALOG_SOURCES)
        throw new Error("source catalog is full");
      return [...current, ...inserted];
    },
    parsed.map((source) => source.id),
    beforeCommit,
  );
  return inserted;
}

export function saveSourceDefinition(
  definition: SourceDefinition,
  options: { expectedCollectionRevision?: string | null; preserveCollections?: boolean; beforeCommit?: () => void } = {},
): void {
  const parsed = SourceDefinitionSchema.parse(definition);
  if (parsed.kind === "link") linkSourceView(parsed);
  if (parsed.kind === "collection") collectionConfig(parsed);
  const cas = Object.prototype.hasOwnProperty.call(options, "expectedCollectionRevision");
  if (cas && parsed.kind !== "collection")
    throw new Error("Collection revision checks require a collection");
  if (cas && options.expectedCollectionRevision !== null)
    CollectionConfigSchema.shape.revision.parse(options.expectedCollectionRevision);
  let encoded: string;
  try {
    encoded = JSON.stringify(parsed);
  } catch {
    throw new Error("source definition must be JSON-serializable");
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_SOURCE_DEFINITION_BYTES) {
    throw new Error("source definition exceeds the size limit");
  }
  mutateCatalog(
    (current) => {
      if (options.preserveCollections && (parsed.kind === "collection" || current.some(def => def.id === parsed.id && def.kind === "collection")))
        throw new Error("资料集请通过文件选择和资料集编辑界面修改。");
      if (cas) {
        const existing = current.find((item) => item.id === parsed.id);
        if (
          options.expectedCollectionRevision === null
            ? existing !== undefined
            : !existing ||
              existing.kind !== "collection" ||
              collectionConfig(existing).revision !== options.expectedCollectionRevision
        )
          throw new Error("Collection revision conflict; reload the collection before saving");
        if (
          options.expectedCollectionRevision !== null &&
          collectionConfig(parsed).revision === options.expectedCollectionRevision
        )
          throw new Error("Collection updates must use a new revision");
      }
      const rest = current.filter((source) => source.id !== parsed.id);
      if (rest.length >= MAX_CATALOG_SOURCES) throw new Error("source catalog is full");
      return [...rest, parsed];
    },
    cas || options.preserveCollections ? parsed.id : undefined,
    options.beforeCommit,
  );
}

export function deleteSourceDefinition(
  id: string,
  options: { expectedCollectionRevision?: string; preserveCollections?: boolean; beforeCommit?: () => void } = {},
): void {
  SourceDefinitionSchema.shape.id.parse(id);
  const cas = Object.prototype.hasOwnProperty.call(options, "expectedCollectionRevision");
  if (cas) CollectionConfigSchema.shape.revision.parse(options.expectedCollectionRevision);
  mutateCatalog(
    (current) => {
      if (options.preserveCollections && current.some(def => def.id === id && def.kind === "collection"))
        throw new Error("请先查看资料集引用影响，再删除资料集。");
      const existing = current.find((item) => item.id === id);
      if (
        cas &&
        (!existing ||
          existing.kind !== "collection" ||
          collectionConfig(existing).revision !== options.expectedCollectionRevision)
      )
        throw new Error("Collection revision conflict; reload the collection before deleting");
      return current.filter((source) => source.id !== id);
    },
    cas || options.preserveCollections ? id : undefined,
    options.beforeCommit,
  );
}
