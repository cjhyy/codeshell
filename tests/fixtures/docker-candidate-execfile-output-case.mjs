// A guarded entry whose reviewed child fails: promisified execFile keeps its output.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const config = JSON.parse(readFileSync(process.env.CODESHELL_DOCKER_CANDIDATE_CONFIG));
const [child] = config.children;
const error = await promisify(execFile)(child.path, child.args, { cwd: config.home }).then(
  () => assert.fail("the reviewed child must fail"),
  (value) => value,
);
assert.equal(error.code, 3);
assert.match(error.stderr, /Another project controller owns this data directory/);
assert.equal(typeof error.stdout, "string");
console.log("PASS guarded execFile failure keeps its output");
