import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.send && process.argv[2]) {
  const stop = new AbortController();
  const close = () => stop.abort();
  process.once("disconnect", close);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  const profile = await mkdtemp(join(tmpdir(), "codeshell-plugin-dev-"));
  try {
    // Apply the private profile before loading the installer or runtime.
    process.env.HOME = profile;
    process.env.USERPROFILE = profile;
    process.env.CODE_SHELL_HOME = join(profile, ".code-shell");
    const { preview } = await import("./author-preview.js");
    await preview(process.argv[2], stop.signal);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
    await rm(profile, { recursive: true, force: true });
  }
}
