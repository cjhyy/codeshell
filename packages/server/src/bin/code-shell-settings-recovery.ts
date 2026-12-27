#!/usr/bin/env node
// Offline administrator entry: no HTTP listener, worker or TUI bootstrap.
import { runSettingsRecoveryCli } from "../serve/settings-recovery-cli.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();
process.exitCode = await runSettingsRecoveryCli();
