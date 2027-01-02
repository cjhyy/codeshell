import { createRequire } from "node:module";

export type SqlValue = string | number | bigint | Uint8Array | null;
export interface StorageStatement {
  sql: string;
  params?: readonly SqlValue[];
}

interface NativeDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: SqlValue[]): unknown[];
    get(...params: SqlValue[]): unknown;
    run(...params: SqlValue[]): unknown;
    finalize?(): void;
  };
  close(): void;
}

export class StorageDatabase {
  private readonly errors = new WeakSet<object>();
  private broken = false;
  constructor(private readonly native: NativeDatabase) {}

  /** A page of this file could not be read since it was opened. */
  get damaged(): boolean {
    return this.broken;
  }

  /** The driver's error says what went wrong, never in which file. One thread
   * works on several, so each database can recognize the errors it raised. */
  raised(error: unknown): boolean {
    return typeof error === "object" && error !== null && this.errors.has(error);
  }
  private attempt<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (typeof error === "object" && error !== null) this.errors.add(error);
      this.broken ||= isCorrupt(error);
      throw error;
    }
  }

  private statement(
    sql: string,
    operation: "all" | "get" | "run",
    params: readonly SqlValue[],
  ): unknown {
    return this.attempt(() => {
      const stmt = this.native.prepare(sql);
      try {
        return stmt[operation](...params);
      } finally {
        stmt.finalize?.();
      } // Bun otherwise defers sqlite3_close_v2 and WAL cleanup until GC.
    });
  }
  all<T = Record<string, SqlValue>>(sql: string, params: readonly SqlValue[] = []): T[] {
    return this.statement(sql, "all", params) as T[];
  }
  get<T = Record<string, SqlValue>>(sql: string, params: readonly SqlValue[] = []): T | undefined {
    return (this.statement(sql, "get", params) ?? undefined) as T | undefined;
  }
  run(sql: string, params: readonly SqlValue[] = []): void {
    this.statement(sql, "run", params);
  }
  exec(sql: string): void {
    this.attempt(() => this.native.exec(sql));
  }
  transaction<T>(callback: () => T): T {
    try {
      this.exec("BEGIN IMMEDIATE");
    } catch (error) {
      // A native file lock can fail transiently before the transaction starts.
      // Retry only that lock acquisition once. Never replay the body or COMMIT,
      // or extend the configured wait for SQLITE_BUSY.
      const sql = error as { code?: string; errcode?: number };
      if (sql?.code !== "SQLITE_IOERR_LOCK" && sql?.errcode !== 3850) throw error;
      this.exec("BEGIN IMMEDIATE");
    }
    try {
      const result = callback();
      if (result instanceof Promise) throw new Error("SQLite transactions must be synchronous");
      this.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite has already ended the transaction after errors such as SQLITE_FULL
      // or SQLITE_IOERR. The caller classifies availability from the original code.
      try {
        this.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
  close(): void {
    this.native.close();
  }
}

type OpenDatabase = (file: string, readOnly?: boolean) => StorageDatabase;
const load = createRequire(import.meta.url);

/** Probe the runtime's actual native driver. Node 20 can load this module
 * without resolving either optional builtin or installing a native addon. */
export function sqliteDriver(): OpenDatabase | undefined {
  try {
    if (process.versions.bun) {
      const { Database } = load("bun:sqlite");
      return (file, readOnly = false) =>
        new StorageDatabase(
          new Database(file, readOnly ? { readonly: true } : { create: true, readwrite: true }),
        );
    }
    const { DatabaseSync } = load("node:sqlite");
    if (typeof DatabaseSync !== "function") return undefined;
    return (file, readOnly = false) => new StorageDatabase(new DatabaseSync(file, { readOnly }));
  } catch {
    return undefined;
  }
}

/** SQLite primary result codes 11 (CORRUPT) and 26 (NOTADB): the file itself is damaged. */
export function isCorrupt(error: unknown): boolean {
  const sql = error as { code?: unknown; errcode?: unknown };
  const primary = Number(sql?.errcode) & 255;
  return (
    primary === 11 ||
    primary === 26 ||
    (typeof sql?.code === "string" && /^SQLITE_(CORRUPT|NOTADB)/.test(sql.code))
  );
}

/** SQLite primary result codes 5 (BUSY) and 6 (LOCKED). */
export function isBusy(error: unknown): boolean {
  const sql = error as { code?: unknown; errcode?: unknown };
  const primary = Number(sql?.errcode) & 255;
  return (
    primary === 5 ||
    primary === 6 ||
    sql?.code === "SQLITE_BUSY" ||
    sql?.code === "SQLITE_LOCKED" ||
    (typeof sql?.code === "string" &&
      (sql.code.startsWith("SQLITE_BUSY_") || sql.code.startsWith("SQLITE_LOCKED_")))
  );
}
