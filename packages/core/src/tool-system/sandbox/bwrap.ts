/**
 * Linux bubblewrap backend.
 *
 * bwrap creates a fresh mount namespace, then bind-mounts only what we tell
 * it. We bind / read-only and overlay writableRoots as read-write, without the
 * files there that decide what runs outside the sandbox (bwrap-mounts.ts). PID,
 * IPC, UTS, cgroup namespaces are unshared. Network is shared unless
 * config.network === "deny".
 *
 * Sensitive directories listed in deniedReads are shadowed with a tmpfs so
 * the inner process literally cannot see them even though `/` is mounted.
 */

import { statSync } from "node:fs";
import { bwrapWriteMounts } from "./bwrap-mounts.js";
import type { SandboxBackend, SandboxConfig } from "./index.js";
import { PROTECTED_PATHS_HINT } from "./protected-paths.js";

export function createBwrapBackend(config: SandboxConfig): SandboxBackend {
  return {
    name: "bwrap",
    wrap(command, opts) {
      const args: string[] = [];

      args.push("--ro-bind", "/", "/");
      args.push("--dev", "/dev");
      args.push("--proc", "/proc");
      args.push("--tmpfs", "/tmp");

      // A file mount cannot cover a directory. Mount an empty read-only
      // filesystem there instead. Apply parent masks last so that a nested
      // rule never needs to create a mount point under an already masked parent.
      const masks: string[] = [];
      for (const denied of [...new Set(config.deniedReads)].sort((a, b) => b.length - a.length)) {
        if (statSync(denied, { throwIfNoEntry: false })?.isDirectory()) {
          masks.push("--tmpfs", denied, "--remount-ro", denied);
        } else {
          masks.push("--ro-bind-try", "/dev/null", denied);
        }
      }

      const mounts = bwrapWriteMounts(config.writableRoots, config.workspaceRoots ?? []);
      args.push(...mounts.args, ...masks);

      args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup");
      if (config.network === "deny") {
        args.push("--unshare-net");
      }

      args.push("--die-with-parent");
      args.push("--chdir", opts.cwd);

      args.push(opts.shell, "-c", command);

      return { file: "bwrap", args, cleanup: mounts.release };
    },
    hintForBlockedOutput(stderr) {
      if (
        /Permission denied|Operation not permitted|Read-only file system|Device or resource busy|Not a directory|No such file or directory.*bwrap/i.test(
          stderr,
        )
      ) {
        return (
          "\n[sandbox:bwrap] A file read or write may have been blocked by the sandbox." +
          PROTECTED_PATHS_HINT +
          " For an installed Skill, load SKILL.md with the Skill tool and inspect references " +
          "with Read or Grep. On Linux, Bash cannot currently read Skill files beneath " +
          "protected directories. For another required write, ask the user to add only its " +
          "intended directory to sandbox.writableRoots in settings.json."
        );
      }
      return undefined;
    },
  };
}
