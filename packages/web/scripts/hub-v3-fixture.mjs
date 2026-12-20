// Browser smoke runs on Node 22.16, including jobs without a workspace build.
// Bundle the same typed fixture and public protocol used in the hook tests.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { build } = createRequire(new URL("../../desktop/package.json", import.meta.url))("esbuild");
const source = (path) => fileURLToPath(new URL(path, import.meta.url));
const result = await build({
  entryPoints: [source("../app/hub-v3.fixture.ts")],
  alias: { "@cjhyy/code-shell-core/session-v2": source("../../core/src/protocol/session-v2.ts") },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
});
const code = Buffer.from(result.outputFiles[0].contents).toString("base64");
export const { HubV3Fixture } = await import("data:text/javascript;base64," + code);
