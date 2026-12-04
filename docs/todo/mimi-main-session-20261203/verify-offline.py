"""Run the trial CLI against an already-built worktree, without provider requests."""
import argparse
import json
import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOKEN = "offline-fixture-secret"
MODEL = "fixture-connection"

# Install the network guard before loading the Engine. Only the provider response
# is scripted for "real". "plural" supplies a future worker's result envelope.
PRELOAD = """
import fs from "node:fs";
import path from "node:path";
globalThis.fetch = async () => {
  fs.writeFileSync(NETWORK, "unexpected request");
  throw new Error("Network disabled by trial fixture");
};
const fakeKey = JSON.parse(fs.readFileSync(SETTINGS, "utf8")).credentials[0].apiKey;
if (process.env.OPENROUTER_API_KEY || process.argv.includes(fakeKey))
  throw new Error("Credential leaked through environment or arguments");
const assertNoKeyCopy = dir => {
  for (const item of fs.readdirSync(dir, {withFileTypes:true})) {
    const name = path.join(dir, item.name);
    if (item.isDirectory()) assertNoKeyCopy(name);
    else if (item.isFile() && fs.readFileSync(name).includes(fakeKey))
      throw new Error("Credential copied to trial storage: " + name);
  }
};
assertNoKeyCopy(process.cwd());
const { OpenAIClient } = await import(PROVIDER);
const { Engine } = await import(CORE);
const mode = fs.readFileSync(MODE, "utf8");
const origin = "下载视频到本地";
const first = {workspaceId: "ws-video", objective: origin};
const other = {workspaceId: "ws-codeshell", objective: "把 README 的安装步骤改成 bun"};
const reply = text => ({kind: "gatewayReply", payload: {text}});
let managerSteps = 0;
OpenAIClient.prototype.createMessage = async function(options) {
  if (this.config.apiKey !== fakeKey || this.config.model !== "offline/model" ||
      this.config.reasoning?.effort !== "high" || this.config.baseUrl !== "https://openrouter.ai/api/v1") {
    throw new Error("Unexpected provider configuration");
  }
  const manager = options.tools?.some(t => t.name === "DelegateWork");
  if (manager) fs.appendFileSync(OBSERVED, "manager\\n");
  assertNoKeyCopy(process.env.HOME);
  managerSteps += Number(manager);
  const revised = "下载视频到本地，转成 MP3，告诉我文件路径";
  const delegate = (id, args) => ({id, toolName: "DelegateWork", args});
  const readme = {workspace_id: other.workspaceId, objective: other.objective};
  if (manager && ["real-steer", "real-steer-two"].includes(mode) && managerSteps === 1)
    await Bun.sleep(1650);
  let toolCalls = [];
  if (manager && mode === "real-steer" && managerSteps > 1)
    toolCalls = [{id:"answer", toolName:"GatewayReply", args:{text:"下载已安排。"}}];
  else if (manager && mode === "real-steer-two" && managerSteps === 2)
    toolCalls = [delegate("revise", {replace_pending_index:1, workspace_id:first.workspaceId, objective:revised}),
                 delegate("readme", {...readme, reply:"下载并转 MP3，README 的安装步骤也会改成 bun。"})];
  else if (manager && mode === "real-multi")
    toolCalls = [delegate("download", {workspace_id:first.workspaceId, objective:origin}),
                 delegate("readme", {...readme, reply:"下载和 README 都已安排。"})];
  else if (manager && mode === "real-compound")
    toolCalls = [delegate("compound", {workspace_id:first.workspaceId, objective:revised,
                                       reply:"视频会下载并转成 MP3，再告诉你路径。"})];
  else if (manager)
    toolCalls = [delegate("offline-call", {workspace_id:first.workspaceId, objective:origin, reply:"我把下载交给工作会话了。"})];
  const usage = {promptTokens: 10, completionTokens: 5, totalTokens: 15};
  this.recordUsage(usage, options);
  return {toolCalls, text: manager ? "" : "标题", usage, stopReason: manager ? "tool_use" : "stop"};
};
if (!["real", "real-steer", "real-steer-two", "real-multi", "real-compound"].includes(mode)) {
  Engine.prototype.run = async function(_task, opts) {
    if (mode === "thrown") throw new Error("fixture 403 " + fakeKey);
    const emit = opts.onStream;
    const result = {status:"accepted", launchStatus:"pending", workspace:{id:first.workspaceId}, objective:origin};
    const markPending = () => emit({type:"tool_result", result:{toolName:"DelegateWork", result:JSON.stringify(result)}});
    this.enqueueSteer = (_session, _text, id) => {
      if (mode === "rejected") return {accepted:false, id};
      return {accepted:true, id};
    };
    emit({type:"stream_request_start", turnNumber:1});
    if (mode !== "late") markPending();
    if (!["fast", "single", "legacy", "model-error", "extra-reply"].includes(mode)) {
      await Bun.sleep(1650);
      if (!["rejected","queued"].includes(mode)) emit({type:"steer_injected", id:"trial-follower"});
      if (mode === "late") markPending();
      emit({type:"stream_request_start", turnNumber:2});
    }
    const pet = {hostActions:[reply("下载和 README 都已安排。")]};
    if (mode === "extra-reply") pet.hostActions.push(reply("重复草稿"));
    if (mode === "single") pet.workDelegation = first;
    else if (!["legacy", "extra-reply"].includes(mode)) {
      pet.workDelegation = {workspaceId:"stale", objective:"旧镜像"};
      pet.workDelegations = [first, other];
    }
    return {reason: mode === "model-error" ? "model_error" : "completed", text:"",
            extensions:{pet}, petWorkDelegation: mode === "single" ? other : first};
  };
}
"""


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def run_suite(root, worktree, bun):
    home, tmp, binaries = (root / name for name in ("source home", "tmp", "bin"))
    for folder in (home / ".code-shell", tmp, binaries):
        folder.mkdir(parents=True)
    fake = {
        "modelConnections": [{"id": MODEL, "model": "offline/model", "credentialId": "one",
                              "catalogId": "openrouter", "paramValues": {"reasoning": "high"}}],
        "credentials": [{"id": "one", "catalogId": "openrouter", "apiKey": TOKEN}],
    }
    settings = home / ".code-shell/settings.json"
    settings.write_text(json.dumps(fake))
    # Keep generated entrypoints away from the checkout and exercise paths with spaces.
    wt = root / "target worktree"
    pet = wt / "packages/pet"
    pet.mkdir(parents=True)
    (wt / "packages/core").symlink_to(worktree / "packages/core")
    (pet / "src").symlink_to(worktree / "packages/pet/src")
    (pet / "node_modules").symlink_to(worktree / "packages/pet/node_modules")
    (wt / "node_modules").symlink_to(worktree / "node_modules")
    mode = root / "fixture-mode"
    network = root / "network-attempt"
    observed = root / "observed"
    preload = root / "preload.mjs"
    source = PRELOAD
    for word, value in {"NETWORK": network, "MODE": mode, "OBSERVED": observed, "SETTINGS": settings,
                        "PROVIDER": worktree / "packages/core/dist/llm/providers/openai.js",
                        "CORE": worktree / "packages/core/dist/index.js"}.items():
        source = source.replace(word, json.dumps(str(value)))
    preload.write_text(source)
    shim = binaries / "bun"
    shim.write_text("#!/bin/sh\nshift\nexec " + shlex.quote(bun) + " run --preload "
                    + shlex.quote(str(preload)) + ' "$@"\n')
    shim.chmod(0o700)
    env = {"OPENROUTER_API_KEY": "unused-outer-key", "HOME": str(home), "TMPDIR": str(tmp), "PATH": str(binaries) + ":" + os.environ["PATH"]}
    sibling = tmp / "mimi-trial-other-job"
    sibling.mkdir()

    def start(name, scenario="download", repeat="1"):
        return subprocess.Popen([str(HERE / "run-trial.sh"), str(wt), MODEL, scenario, repeat, name],
                                cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True)

    def finish(proc, success, marker=None):
        try:
            output = proc.communicate(timeout=60)[0]
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            raise
        require(TOKEN not in output, "credential in output:\n" + output.replace(TOKEN, "[redacted]"))
        require((proc.returncode == 0) == success, f"unexpected exit {proc.returncode}\n{output}")
        if marker:
            require(marker in output, f"missing {marker}\n{output}")
        return output

    def trial(case, scenario, expect, marker):
        mode.write_text(case)
        file = case + ".jsonl"
        finish(start(file, scenario), expect, marker)
        data = (root / file).read_text()
        require(TOKEN not in data, "JSONL contains credential")
        return json.loads(data)

    real = trial("real", "download", True, " OK ")
    require(real["modelCalls"] == 1 and observed.read_text().count("manager") == 1,
            "expected a real Engine step with one scripted provider response")
    require(real["delegations"][0]["workspaceId"] == "ws-video" and len(real["replies"]) == 1,
            "real DelegateWork did not record a delegation and a draft")
    print("ok: real Engine, preset, provider selection, tool and draft")

    steered = trial("real-steer", "steer", False, "expected one revised objective")
    require(steered["injection"] == "injected" and steered["modelCalls"] == 2,
            "real Engine failed to consume the queued follow-up after DelegateWork")
    print("ok: real step-boundary steer, stale objective rejected")

    revised = {"workspaceId": "ws-video", "objective": "下载视频到本地，转成 MP3，告诉我文件路径"}
    readme = {"workspaceId": "ws-codeshell", "objective": "把 README 的安装步骤改成 bun"}
    two = trial("real-steer-two", "steer-two", True, " OK ")
    require(two["injection"] == "injected" and two["pendingAtInjection"] == real["delegations"][0]
            and two["delegations"] == [revised, readme] and len(two["replies"]) == 1,
            "steering must revise the original, dispatch the README and keep one draft")
    independent = trial("real-multi", "multi", True, " OK ")
    require(independent["delegations"] == [real["delegations"][0], readme] and len(independent["replies"]) == 1,
            "two independent tasks must stay in their respective workspaces")
    compound = trial("real-compound", "compound", True, " OK ")
    require(compound["delegations"] == [revised] and len(compound["replies"]) == 1,
            "steps of one task must stay in one objective")
    print("ok: real Engine steer-two, multi and compound scenarios")

    multi = trial("plural", "steer-other-work", True, " OK ")
    require(len(multi["delegations"]) == 2 and multi["pendingAtInjection"] == multi["delegations"][0],
            "plural result lost or stale singleton used")
    for case in ("single", "legacy"):
        row = trial(case, "download", True, " OK ")
        require(row["delegations"][0]["workspaceId"] == "ws-video", "invalid fallback")
    for case, state in (("fast", "not-fired"), ("rejected", "rejected"), ("queued", "queued"),
                        ("late", "injected")):
        row = trial(case, "steer-other-work", False, "UNCOVERED")
        require(row["injection"] == state, f"wrong injection outcome for {case}")
    trial("extra-reply", "download", False, "expected one final Gateway draft")
    trial("model-error", "download", False, "model_error")
    thrown = trial("thrown", "download", False, "runner_error")
    require(thrown["errors"] == ["fixture 403 [redacted]"], "missing redacted exception")
    print("ok: plural and single results, steer windows, duplicate drafts, model error")

    def summary(rows, scenario, repeat):
        file = root / "matrix.jsonl"
        file.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return subprocess.run(["python3", "-I", str(HERE / "summarize.py"), "--model", MODEL,
                               "--scenarios", scenario, "--repeat", str(repeat), str(file)],
                              capture_output=True, text=True)

    for rows, scenarios, repeat, marker in (
        ([multi, multi], "steer-other-work", 2, "duplicate"),
        ([multi], "steer-other-work", 2, "missing sample"),
        ([multi], "steer-other-work,steer", 1, "missing sample"),
        ([dict(multi, model="other")], "steer-other-work", 1, "unexpected sample"),
        ([dict(multi, delegations=multi["delegations"][:1])], "steer-other-work", 1, "FAIL"),
        ([dict(multi, delegations=list(reversed(multi["delegations"])))], "steer-other-work", 1, "FAIL"),
    ):
        result = summary(rows, scenarios, repeat)
        require(result.returncode != 0 and marker in result.stderr + result.stdout, marker)
    print("ok: sample matrix, missing and duplicate rows, original-work retention")

    mode.write_text("single")
    finish(start("used.jsonl"), True)
    old = (root / "used.jsonl").read_bytes()
    finish(start("used.jsonl"), False)
    require((root / "used.jsonl").read_bytes() == old, "overwrote results")
    first, second = start("parallel-1.jsonl"), start("parallel-2.jsonl")
    finish(first, True)
    finish(second, True)
    finish(start("bad.jsonl", "unknown"), False)
    finish(start("zero.jsonl", repeat="0"), False)
    shim.write_text("#!/bin/sh\ncat >/dev/null\nexit 17\n")
    proc = start("failed.jsonl")
    finish(proc, False)
    require(proc.returncode == 17, "Bun failure masked")
    shim.write_text("#!/bin/sh\ncat >/dev/null\nexit 0\n")
    finish(start("missing.jsonl"), False)
    invalid = dict(fake, modelConnections=[{**fake["modelConnections"][0], "catalogId": "other"}])
    settings.write_text(json.dumps(invalid))
    finish(start("invalid-connection.jsonl"), False, "Cannot read the selected OpenRouter")
    require(not (root / "invalid-connection.jsonl").exists(), "wrote results for a refused connection")
    require(sibling.exists() and list(tmp.iterdir()) == [sibling], "wrong temporary cleanup")
    require(not list(pet.glob(".mimi-trial.*")), "runner leaked into the checkout")
    require(not network.exists(), "trial attempted a network request")
    print("ok: exit propagation, missing output, exclusive output, parallel runs and scoped cleanup")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("worktree", type=Path)
    args = parser.parse_args()
    wt = args.worktree.resolve()
    bun = shutil.which("bun")
    if not bun or not (wt / "packages/core/dist/llm/providers/openai.js").is_file():
        parser.error("pass a built worktree with installed dependencies and bun on PATH")
    with tempfile.TemporaryDirectory(prefix="mimi-offline-") as folder:
        run_suite(Path(folder), wt, bun)
