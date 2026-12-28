import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";

const script = fileURLToPath(new URL("scripted-cli.mjs", import.meta.url));

export type ScriptedCliKind = "codex" | "claude-code";

export interface ScriptedCliEvent {
  cli: "codex" | "claude";
  pid: number;
  event: string;
  text?: string;
  threadId?: string;
  resume?: string;
}

/** Installs scripted-cli.mjs as `codex` and `claude` in a private directory, and supplies the
 * services a Host lifecycle needs besides the ones that find those two programs. */
export function scriptedClis() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cs-scripted-clis-")));
  const [bin, cwd, codexHome] = ["bin", "project", "codex"].map((name) => join(root, name));
  for (const directory of [bin, cwd, codexHome]) mkdirSync(directory);
  /** Without `exec` the shell stays the parent of the CLI, like a wrapper script. */
  const install = (cli: "codex" | "claude", exec = true) =>
    writeFileSync(
      join(bin, cli),
      [
        "#!/bin/sh",
        `export FIXTURE_DIR="${root}"`,
        `${exec ? "exec " : ""}"${process.execPath}" "${script}" ${cli} "$@"`,
        "exit $?",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
  install("codex");
  install("claude");
  const log = join(root, "log");
  const received = (event?: string): ScriptedCliEvent[] =>
    // A CLI may be writing right now: what follows the last newline is not a whole line yet.
    (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : [])
      .map((line) => JSON.parse(line) as ScriptedCliEvent)
      .filter((entry) => !event || entry.event === event);
  const events: StreamEvent[] = [];
  return {
    root,
    cwd,
    codexHome,
    install,
    received,
    /** Every event the Host published. */
    events,
    /** The only place a lifecycle may look for either program. */
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, CODEX_HOME: codexHome },
    /** Paths of the threads `codex` has saved. */
    savedThreads: () =>
      readdirSync(codexHome, { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(".jsonl"))
        .map((path) => join(codexHome, path)),
    /** Create or remove one of the files that steer the CLI. */
    steer: (name: string, on = true) =>
      on ? writeFileSync(join(root, name), "") : rmSync(join(root, name), { force: true }),
    request: (kind: ScriptedCliKind, sessionId: string) => ({
      kind,
      sessionId,
      cwd,
      mainRoot: cwd,
      ...(kind === "codex"
        ? { model: "gpt-5.6-sol", modelKey: "codex/gpt-5.6-sol" }
        : { model: "sonnet", modelKey: "claude-code/sonnet" }),
      permissionMode: "bypassPermissions" as const,
    }),
    async until(condition: () => boolean, what: string) {
      for (const deadline = Date.now() + 60_000; !condition(); ) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    deps: {
      featureFlags: () => ({ external_agent_runtime: true }),
      readMainAuthority: () => ({ projectTrusted: true }),
      registerSession() {},
      releaseSession() {},
      captureHistoryWrite: () => () => {},
      beforeInterrupt() {},
      runProofAutoApproves: () => false,
      createMainToolDispatch: () => async () => {
        throw new Error("This Host has no Main tools");
      },
      emit: (_id: string, event: StreamEvent) => void events.push(event),
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
