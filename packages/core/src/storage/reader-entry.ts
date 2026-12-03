import { serveStorageReader, type StorageReaderContext } from "./reader.js";
import type { SqlValue } from "./driver.js";

// The default read thread answers ad-hoc SELECTs on its query_only connection.
// Product stores register named reads in their own reader module instead.
await serveStorageReader({
  sql: (ctx: StorageReaderContext, payload) => {
    const { sql, params } = payload as { sql: string; params?: SqlValue[] };
    return ctx.db.all(sql, params);
  },
});
