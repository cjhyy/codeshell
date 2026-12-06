/** Keep the launching process alive until the guarded child records its original parent. */
export async function startDetachedCandidateNode(
  entry,
  output,
  receiptPath = "/data/home/.candidate/guard.jsonl",
  timeoutMs = 5_000,
) {
  // This function is also embedded in the fixed Node fixture program passed to Docker.
  const { spawn } = await import("node:child_process");
  const { closeSync, constants, fstatSync, openSync, readSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const fd = openSync(receiptPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let child;
  let proved = false;
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > 4 * 1024 * 1024)
      throw new Error("Invalid fixture receipt");
    const argvHash = createHash("sha256")
      .update(JSON.stringify([entry]))
      .digest("hex");
    const policyHash = process.env.CODESHELL_DOCKER_CANDIDATE_CONFIG_HASH;
    if (!/^[a-f0-9]{64}$/.test(policyHash ?? "")) throw new Error("Fixture policy is missing");
    child = spawn(process.execPath, [entry], {
      detached: true,
      stdio: ["ignore", output, output],
    });
    let failure;
    child.once("error", (error) => {
      failure = error;
    });
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error("Fixture child exited before preload proof");
      const size = fstatSync(fd).size;
      if (size < before.size || size > 4 * 1024 * 1024)
        throw new Error("Invalid fixture receipt growth");
      if (size > before.size) {
        const bytes = Buffer.alloc(size - before.size);
        const read = readSync(fd, bytes, 0, bytes.length, before.size);
        const lastNewline = bytes.subarray(0, read).lastIndexOf(10);
        const lines =
          lastNewline < 0 ? [] : bytes.subarray(0, lastNewline).toString("utf8").split("\n");
        if (
          lines.some((line) => {
            const row = JSON.parse(line);
            return (
              row.event === "pre-core" &&
              row.pid === child.pid &&
              row.ppid === process.pid &&
              row.policyHash === policyHash &&
              row.argvHash === argvHash
            );
          })
        ) {
          proved = true;
          child.unref();
          return child;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Fixture child preload proof timed out");
  } finally {
    if (!proved) child?.kill("SIGKILL");
    closeSync(fd);
  }
}
