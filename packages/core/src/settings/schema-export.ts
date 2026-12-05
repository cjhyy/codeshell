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

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z, type ZodRawShape } from "zod";
import { SettingsSchema } from "./schema.js";

/**
 * Generate the JSON Schema for the settings object. Keep the named draft-7 definition used by existing editor references.
 */
export function settingsJsonSchema(extensionFields: ZodRawShape = {}): Record<string, unknown> {
  for (const key of Object.keys(extensionFields)) {
    if (Object.hasOwn(SettingsSchema.shape, key))
      throw new Error(`Cannot redefine setting "${key}"`);
  }
  const schema = SettingsSchema.extend(extensionFields);
  const { $schema, ...settings } = z.toJSONSchema(schema, {
    target: "draft-07",
    io: "input",
    unrepresentable: "any",
    override({ zodSchema, jsonSchema }) {
      // Editors flag misspelled keys in sections which strip them during parsing.
      const definition = zodSchema._zod.def;
      if (definition.type === "object" && !definition.catchall)
        jsonSchema.additionalProperties = false;
    },
  });
  return {
    $schema,
    $ref: "#/definitions/CodeShellSettings",
    definitions: { CodeShellSettings: settings },
  };
}

/**
 * Write the schema to `<dir>/settings.schema.json` using the same atomic
 * tmp-file + rename dance as SettingsManager.atomicWriteJson, so a concurrent
 * reader never sees a half-written file. Returns the absolute output path.
 */
export function writeSettingsSchemaFile(dir: string, extensionFields?: ZodRawShape): string {
  const out = join(dir, "settings.schema.json");
  mkdirSync(dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(settingsJsonSchema(extensionFields), null, 2), "utf-8");
  renameSync(tmp, out);
  return out;
}
