/**
 * JSON Schema export for the settings file.
 *
 * Editors (VS Code et al.) can point a `$schema` at the emitted
 * `settings.schema.json` to get autocomplete + validation when hand-editing
 * `~/.code-shell/settings.json` or `<project>/.code-shell/settings.json`.
 *
 * This module is side-effect free: it only EXPOSES the generator and a writer.
 * `manager.load()` deliberately does NOT call these — emitting a file during
 * load would pollute test HOMEs and add disk I/O to every settings read. Hosts
 * write it explicitly during startup as a best-effort editor aid.
 */

import { join } from "node:path";
import { zodToJsonSchema } from "zod-to-json-schema";
import { writeFileAtomic } from "../utils/file-mutex.js";
import { SettingsSchema } from "./schema.js";

/**
 * Generate the JSON Schema for the settings object. The `name` option makes
 * the root a `$ref` into `definitions.CodeShellSettings`, which is the shape
 * editors expect when wiring up `$schema`.
 */
export function settingsJsonSchema(): Record<string, unknown> {
  return zodToJsonSchema(SettingsSchema, { name: "CodeShellSettings" }) as Record<string, unknown>;
}

/**
 * Atomically write the schema to `<dir>/settings.schema.json` and return its path.
 */
export function writeSettingsSchemaFile(dir: string): string {
  const out = join(dir, "settings.schema.json");
  writeFileAtomic(out, JSON.stringify(settingsJsonSchema(), null, 2));
  return out;
}
