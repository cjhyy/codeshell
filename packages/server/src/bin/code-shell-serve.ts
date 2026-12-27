#!/usr/bin/env node
// Headless no-account web host CLI. See serve/cli.ts.
import { runServeCli } from "../serve/cli.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();
runServeCli().catch((error) => {
  console.error(`[serve] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
