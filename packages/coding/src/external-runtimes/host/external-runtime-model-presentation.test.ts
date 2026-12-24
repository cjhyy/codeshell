import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalRuntimeDirectory } from "./external-runtime-directory.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A `codex` on PATH whose catalog lists one image model and one text-only model. */
function fakeCodex() {
  const root = mkdtempSync(join(tmpdir(), "cs-model-presentation-"));
  roots.push(root);
  const messages = join(root, "messages");
  writeFileSync(
    join(root, "codex"),
    `#!${process.execPath}
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  if (m.method) appendFileSync(${JSON.stringify(messages)}, m.method + "\\n");
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "fixture/0.200.0" } });
  if (m.method === "model/list") return send({ id: m.id, result: {
    data: [
      { model: "new-model", displayName: "New Model", isDefault: true, inputModalities: ["text", "image"] },
      { model: "text-model", displayName: "Text Model", inputModalities: ["text"] },
    ],
    nextCursor: null,
  } });
});
`,
    { mode: 0o700 },
  );
  const listed = () => {
    try {
      return readFileSync(messages, "utf8").match(/model\/list/g)?.length ?? 0;
    } catch {
      return 0;
    }
  };
  return { root, listed };
}

test("a selected Codex model the bundled list lacks still accepts images and then shows discovery", async () => {
  const { root, listed } = fakeCodex();
  const { promise: discovered, resolve } = Promise.withResolvers<void>();
  let changes = 0;
  const directory = new ExternalRuntimeDirectory(root, { PATH: root }, undefined, () => {
    changes++;
    resolve();
  });

  // Before any discovery the row is a placeholder, but it must not claim the
  // model is text-only: that blocks every image in the composer.
  expect(directory.modelPresentation("codex/new-model", root, false)).toEqual([
    expect.objectContaining({
      key: "codex/new-model",
      label: "Codex · new-model",
      supportsVision: true,
    }),
  ]);

  // That read started discovery in the background and announced the result.
  await discovered;
  expect(listed()).toBe(1);
  expect(changes).toBe(1);

  expect(directory.modelPresentation("codex/new-model", root, false)).toEqual([
    expect.objectContaining({ label: "Codex · New Model", supportsVision: true }),
  ]);
  // A model the CLI reports as text-only stays blocked.
  expect(directory.modelPresentation("codex/text-model", root, false)).toEqual([
    expect.objectContaining({ label: "Codex · Text Model", supportsVision: false }),
  ]);
  // Answering from the cache starts no further CLI.
  await new Promise((done) => setTimeout(done, 50));
  expect(listed()).toBe(1);
  expect(changes).toBe(1);
});
