/** Preloaded into a child process: ends it the way a power cut would, right before its Nth rename. */
import { createRequire } from "node:module";

type Rename = (...args: unknown[]) => unknown;

// Changed here, the functions are what every later import of the modules gets.
const load = createRequire(import.meta.url) as (id: string) => Record<string, Rename>;
let remaining = Number(process.env.KILL_BEFORE_RENAME);
for (const [module, name] of [
  [load("node:fs"), "renameSync"],
  [load("node:fs/promises"), "rename"],
] as const) {
  const rename = module[name]!;
  module[name] = (...args) => {
    if (--remaining === 0) process.kill(process.pid, "SIGKILL");
    return rename(...args);
  };
}
