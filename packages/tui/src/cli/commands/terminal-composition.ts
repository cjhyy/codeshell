import { compileComposition } from "@cjhyy/code-shell-core";
import { createCodingModule } from "@cjhyy/code-shell-capability-coding/capability";

/** A fresh coding composition for a terminal run, REPL, or unattended cron. */
export function createTerminalComposition() {
  return compileComposition({
    modules: [createCodingModule()],
    expectedModules: ["coding"],
  });
}
