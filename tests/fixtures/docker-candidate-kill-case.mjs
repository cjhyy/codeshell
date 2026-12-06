// A guarded launcher stops its reviewed child at once, through the handle and the group.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(process.env.CODESHELL_DOCKER_CANDIDATE_CONFIG));
const [reviewed] = config.children;
const byHandle = spawn(reviewed.path, reviewed.args, { cwd: config.home, stdio: "ignore" });
byHandle.kill("SIGKILL");
await once(byHandle, "close");
const byGroup = spawn(reviewed.path, reviewed.args, {
  cwd: config.home,
  detached: true,
  stdio: "ignore",
});
process.kill(-byGroup.pid, "SIGKILL");
await once(byGroup, "close");
console.log("PASS launcher killed its reviewed children");
