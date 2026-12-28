import { readFileSync } from "node:fs";
import { join } from "node:path";

// Caller must independently verify the executable, its hash and the private environment.
export function isRuntimeGroup(kind, args, options) {
  if (
    options.detached !== true ||
    options.shell !== false ||
    !Array.isArray(options.stdio) ||
    options.stdio.length !== 3 ||
    !options.stdio.every((stream) => stream === "pipe")
  )
    return false;
  if (kind === "codex") return args[0] === "app-server";
  return (
    kind === "claude" &&
    args[0] === "-p" &&
    args[1] === "--input-format" &&
    args[2] === "stream-json"
  );
}

export function trackRuntimeGroups(record) {
  const detachedChildren = new Set();
  process.once("exit", () => {
    for (const pid of detachedChildren) {
      try {
        process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
  });
  return (child) => {
    if (child.pid) {
      const pid = child.pid;
      detachedChildren.add(pid);
      record("spawned-detached", { childPid: pid });
      child.once("exit", () => {
        detachedChildren.delete(pid);
        record("exited-detached", { childPid: pid });
      });
    }
    return child;
  };
}

export function reapRuntimeGroups(root, leader) {
  // The launcher owns the Main process group even if Main exited first.
  if (leader && process.platform !== "win32") {
    try {
      process.kill(-leader, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  // CLI transports intentionally start their own process groups. Reap only
  // those minted by this launcher's hashed fixture guard and not observed exiting.
  {
    const owned = new Set();
    try {
      for (const line of readFileSync(join(root, "guard.jsonl"), "utf8").trim().split("\n")) {
        const event = JSON.parse(line);
        if (event.event === "spawned-detached") owned.add(event.childPid);
        if (event.event === "exited-detached") owned.delete(event.childPid);
      }
      for (const pid of owned) {
        if (!Number.isSafeInteger(pid) || pid <= 1)
          throw new Error("Invalid owned fixture process");
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
