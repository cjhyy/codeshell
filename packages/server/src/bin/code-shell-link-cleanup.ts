#!/usr/bin/env node
import { runLegacyLinkCleanupCli } from "../links/legacy-cleanup-cli.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();
process.exitCode = await runLegacyLinkCleanupCli();
