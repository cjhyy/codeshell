import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateChromiumDefaults,
  validateCandidateChromiumArguments,
  validateCandidateDriverDocker,
} from "../scripts/docker-candidate-driver.mjs";
import {
  candidateChildPreloadMismatch,
  candidateChildPreloadsInFlight,
  candidatePanelEntryHashes,
  candidatePrivateEnvironment,
} from "../scripts/docker-candidate-setup.mjs";
import { candidateFile, candidateHash } from "../scripts/docker-candidate-guard.mjs";
import {
  candidateProjectNames,
  candidateMissingContainer,
} from "../scripts/docker-candidate-adapter.mjs";
import { validateCandidateNativeArguments } from "../scripts/docker-candidate-native-argv.mjs";
import {
  downloadFixtureInstaller,
  downloadFixtureReceiptSource,
} from "../scripts/smoke-cloud-download.mjs";

test("child preload receipt diagnoses exact mismatches using only bounded labels", () => {
  const child = {
    pid: 41,
    childPid: 42,
    childRole: "installer",
    childPolicyHash: "policy-private",
    argvHash: "argv-private",
  };
  const exact = {
    pid: 42,
    ppid: 41,
    role: "installer",
    policyHash: "policy-private",
    argvHash: "argv-private",
  };
  const exited = [{ event: "child-closed", pid: 41, childPid: 42, code: null, signal: "SIGTERM" }];
  expect(candidateChildPreloadMismatch(child, [exact], [])).toBeNull();
  expect(candidateChildPreloadMismatch(child, [exact, { ...exact, ppid: 1 }], [])).toBeNull();
  expect(candidateChildPreloadMismatch(child, [], exited)).toBe(
    "role=installer,proof=missing,exit=signal",
  );
  expect(candidateChildPreloadMismatch(child, [{ ...exact, ppid: 1 }], [])).toBe(
    "role=installer,proof=reparented,exit=pending",
  );
  expect(candidateChildPreloadMismatch(child, [{ ...exact, ppid: 7 }], [])).toBe(
    "role=installer,proof=parent,exit=pending",
  );
  expect(candidateChildPreloadMismatch(child, [{ ...exact, argvHash: "different" }], [])).toBe(
    "role=installer,proof=argv,exit=pending",
  );
  expect(candidateChildPreloadMismatch({ ...child, childRole: "do not log" }, [exact], [])).toBe(
    "role=unknown,proof=role,exit=pending",
  );
});

test("ordered runtime receipts ignore PID numbers reused by an earlier or later generation", () => {
  const started = (pid: number, childPid: number) => ({
    event: "child-started",
    pid,
    childPid,
    isNode: true,
    childRole: "installer",
    childPolicyHash: "policy",
    argvHash: "argv",
  });
  const preCore = (pid: number, ppid: number, role = "installer") => ({
    event: "pre-core",
    pid,
    ppid,
    role,
    policyHash: "policy",
    argvHash: "argv",
  });
  const preload = (rows: Record<string, unknown>[]) =>
    rows.filter((row) => row.event === "pre-core");
  const check = (rows: Record<string, unknown>[], child: Record<string, unknown>) =>
    candidateChildPreloadMismatch(child, preload(rows), rows);

  // Generation 1 child 42 preloaded under 41; generation 2 reuses 42 under
  // parent 30 and has not preloaded yet when the guard file is read.
  const earlier = started(41, 42);
  const later = started(30, 42);
  const rows = [
    preCore(1, 0, "runtime"),
    earlier,
    preCore(42, 41),
    preCore(1, 0, "runtime"),
    later,
  ];
  expect(check(rows, earlier)).toBeNull();
  expect(check(rows, later)).toBe(
    "role=installer,proof=missing,exit=pending,parent=unseen,parentExit=pending,boot=2/2",
  );
  expect(candidateChildPreloadsInFlight(rows)).toBe(true);
  const settled = [...rows, preCore(42, 30)];
  expect(check(settled, later)).toBeNull();
  expect(candidateChildPreloadsInFlight(settled)).toBe(false);

  // A child cut off by the project stop before its preload is not credited
  // with the next generation's process that reuses its PID.
  const cut = started(41, 42);
  const restarted = [cut, preCore(1, 0, "runtime"), preCore(42, 9)];
  expect(check(restarted, cut)).toBe(
    "role=installer,proof=interrupted,exit=pending,parent=unseen,parentExit=pending,boot=0/1",
  );
  expect(candidateChildPreloadsInFlight(restarted)).toBe(false);

  // A closed child is not credited with a later process that reuses its PID.
  const closed = started(41, 42);
  const reused = [
    closed,
    { event: "child-closed", pid: 41, childPid: 42, code: 1, signal: null },
    preCore(42, 41),
  ];
  expect(check(reused, closed)).toBe(
    "role=installer,proof=missing,exit=error,parent=unseen,parentExit=pending,boot=0/0",
  );

  // A worker that started a child and was killed before the child preloaded.
  const orphan = started(30, 42);
  const killed = [
    preCore(1, 0, "runtime"),
    { ...preCore(30, 1), role: "worker" },
    orphan,
    { event: "child-closed", pid: 1, childPid: 30, code: null, signal: "SIGKILL" },
    preCore(42, 1),
  ];
  expect(check(killed, orphan)).toBe(
    "role=installer,proof=reparented,exit=pending,parent=worker,parentExit=signal,boot=1/1",
  );
});

test("a reviewed detached child reparented to init proves its launcher only by the stamped PID", () => {
  const child = {
    event: "child-started",
    pid: 41,
    childPid: 42,
    isNode: true,
    childRole: "installer",
    childPolicyHash: "policy",
    argvHash: "argv",
  };
  const preload = (extra: Record<string, unknown>) => ({
    event: "pre-core",
    pid: 42,
    role: "installer",
    policyHash: "policy",
    argvHash: "argv",
    ...extra,
  });
  const check = (entry: Record<string, unknown>) => {
    const rows = [child, entry];
    return candidateChildPreloadMismatch(child, [entry], rows);
  };
  // The Video Download CLI starts its background worker and exits at once.
  expect(check(preload({ ppid: 1, launcherPid: 41 }))).toBeNull();
  expect(check(preload({ ppid: 1, launcherPid: 7 }))?.split(",")[1]).toBe("proof=reparented");
  expect(check(preload({ ppid: 1 }))?.split(",")[1]).toBe("proof=reparented");
  // The stamp never replaces a living, different parent.
  expect(check(preload({ ppid: 9, launcherPid: 41 }))?.split(",")[1]).toBe("proof=parent");
});

test("only a child its launcher killed before preload may lack a preload proof", () => {
  const child = {
    event: "child-started",
    pid: 1,
    childPid: 42,
    isNode: true,
    childRole: "installer",
    childPolicyHash: "policy",
    argvHash: "argv",
  };
  const kill = (pid = 1) => ({
    event: "child-kill-requested",
    pid,
    childPid: 42,
    signal: "SIGTERM",
  });
  const closed = (signal: string | null, code: number | null = null) => ({
    event: "child-closed",
    pid: 1,
    childPid: 42,
    code,
    signal,
  });
  const check = (rows: Record<string, unknown>[]) =>
    candidateChildPreloadMismatch(child, [], [child, ...rows]);
  // A Panel task cancelled right after it started.
  expect(check([kill(), closed("SIGTERM")])).toBeNull();
  expect(
    check([closed("SIGTERM")])
      ?.split(",")
      .slice(1, 3)
      .join(","),
  ).toBe("proof=missing,exit=signal");
  expect(
    check([kill(), closed(null, 0)])
      ?.split(",")
      .slice(1, 3)
      .join(","),
  ).toBe("proof=missing,exit=success");
  expect(
    check([kill(7), closed("SIGTERM")])
      ?.split(",")
      .slice(1, 3)
      .join(","),
  ).toBe("proof=missing,exit=signal");
  expect(
    check([closed("SIGTERM"), kill()])
      ?.split(",")
      .slice(1, 3)
      .join(","),
  ).toBe("proof=missing,exit=signal");
});

test("static Panel inventory accepts the frozen Video bundle size but remains bounded at 16 MiB", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "candidate-panel-inventory-")));
  const entry = join(directory, "main.mjs");
  try {
    // Same byte size as frozen Video 0.7.3 app/main.mjs; these bytes are never executed.
    const fixture = Buffer.alloc(8_998_507, 0x20);
    writeFileSync(entry, fixture, { mode: 0o600 });
    expect(candidatePanelEntryHashes(directory)).toEqual([candidateHash(fixture)]);
    expect(() => candidateFile(entry)).toThrow("refused");
    expect(() => candidateFile(entry, { maximum: 8 * 1024 * 1024 })).toThrow("refused");
    const boundary = Buffer.alloc(16 * 1024 * 1024, 0x20);
    writeFileSync(entry, boundary);
    expect(candidatePanelEntryHashes(directory)).toEqual([candidateHash(boundary)]);
    writeFileSync(entry, Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
    expect(() => candidatePanelEntryHashes(directory)).toThrow("refused");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("frozen Playwright sandbox argv accepts only a real private profile and the exact capture options", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "candidate-browser-argv-")));
  const directory = join(home, "playwright_chromiumdev_profile-owned");
  mkdirSync(directory, { mode: 0o700 });
  const args = [
    ...candidateChromiumDefaults,
    `--user-data-dir=${directory}`,
    "--remote-debugging-pipe",
    "--no-startup-window",
  ];
  try {
    expect(validateCandidateChromiumArguments(args, { temporaryRoot: home })).toBe(directory);
    for (const changed of [
      [...args, "--no-sandbox"],
      args.map((arg) => (arg === "--headless" ? "--proxy-server=http://external.invalid" : arg)),
      [
        ...candidateChromiumDefaults,
        "--load-extension=/tmp/extension",
        ...args.slice(candidateChromiumDefaults.length),
      ],
      args.map((arg) => (arg === "--no-startup-window" ? "https://external.invalid/" : arg)),
    ])
      expect(() => validateCandidateChromiumArguments(changed, { temporaryRoot: home })).toThrow(
        "refused",
      );
    chmodSync(directory, 0o755);
    expect(() => validateCandidateChromiumArguments(args, { temporaryRoot: home })).toThrow(
      "refused",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("driver Docker fixture rejects arbitrary targets, shell, config, privilege and network changes", () => {
  const installationId = "7fd72c35-cf18-498b-9bb7-f06705d59cca";
  const project = { id: "a1de6837-ce16-4d5c-a320-180b9cb38b58", ownerId: "fixture", generation: 1 };
  const names = candidateProjectNames(installationId, project);
  const policy = {
    installationId,
    projects: [project],
    image: "fixture:immutable",
    ownedResources: new Map(),
  };
  expect(
    validateCandidateDriverDocker(["exec", names.container, "node", "--input-type=module"], policy)
      .kind,
  ).toBe("exec");
  expect(
    validateCandidateDriverDocker(
      ["exec", names.container, "node", "-e", downloadFixtureReceiptSource],
      policy,
    ).kind,
  ).toBe("exec");
  expect(
    validateCandidateDriverDocker(
      ["exec", "-i", names.container, ...downloadFixtureInstaller("a".repeat(64))],
      policy,
    ).kind,
  ).toBe("exec");
  for (const args of [
    ["exec", "other", "node", "--input-type=module"],
    ["exec", names.container, "sh", "-c", "exit 0"],
    ["run", "--privileged", policy.image],
    ["context", "inspect"],
    ["exec", names.container, "curl", "https://external.invalid/"],
    ["volume", "rm", "other"],
    ["exec", "--network", "host", names.container, "node", "-e", "0"],
  ])
    expect(() => validateCandidateDriverDocker(args, policy)).toThrow("refused");
});

test("download acceptance reads only the real panel service receipt for the fixture URL", () => {
  const directory = mkdtempSync(join(tmpdir(), "candidate-download-service-"));
  const match = "a1de6837-ce16-4d5c-a320-180b9cb38b58";
  const other = "7fd72c35-cf18-498b-9bb7-f06705d59cca";
  const source = downloadFixtureReceiptSource.replace(
    '"/workspace/.mimi-download-cli/jobs"',
    JSON.stringify(join(directory, "jobs")),
  );
  const read = () => JSON.parse(execFileSync("node", ["-e", source], { encoding: "utf8" }));
  try {
    expect(read()).toEqual([]);
    const fixture = {
      source: "panel",
      url: "http://127.0.0.1:18793/first.mp4",
      status: "running",
      attempt: 1,
      files: [],
      privateData: "hidden",
    };
    for (const [id, record] of [
      [match, fixture],
      [other, { ...fixture, source: "cli" }],
    ] as const) {
      const jobPath = join(directory, "jobs", id);
      mkdirSync(jobPath, { recursive: true });
      writeFileSync(join(jobPath, "task.json"), JSON.stringify({ id, ...record }));
    }
    expect(read()).toEqual([{ id: match, status: "running", attempt: 1, files: [] }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("private Docker environment does not inherit model, proxy, Docker registry or Node injection variables", () => {
  const env = candidatePrivateEnvironment("/private/fixture", "unix:///var/run/docker.sock");
  expect(env.HOME).toBe("/private/fixture");
  for (const key of [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "DOCKER_CONFIG",
    "DOCKER_AUTH_CONFIG",
    "NODE_OPTIONS",
  ])
    expect(key in env).toBe(false);
  expect(() =>
    candidatePrivateEnvironment("/private/fixture", "tcp://external.invalid:2375"),
  ).toThrow("refused");
});

test("missing-container cleanup accepts only exact captured names with a normal CLI exit1", () => {
  const name = "candidate-helper-captured";
  for (const prefix of ["Error: ", "Error response from daemon: "])
    for (const kind of ["container", "object"])
      expect(
        candidateMissingContainer({ code: 1, stderr: `${prefix}No such ${kind}: ${name}\n` }, name),
      ).toBe(true);
  for (const value of [
    { code: 1, stderr: "daemon context not found" },
    { code: 1, stderr: `Error: No such container: other` },
    { code: 1, stderr: `Error: No such container: ${name}\nadditional daemon failure` },
    { code: 1, killed: true, stderr: `Error: No such container: ${name}` },
    { code: null, signal: "SIGTERM", stderr: `Error: No such container: ${name}` },
  ])
    expect(candidateMissingContainer(value, name)).toBe(false);
});

test("container native argv admits fixed consumers and rejects network/protocol/postprocessor additions", () => {
  expect(() => validateCandidateNativeArguments("/usr/bin/ffmpeg", ["-version"])).not.toThrow();
  expect(() => validateCandidateNativeArguments("/usr/bin/ffprobe", ["-version"])).not.toThrow();
  expect(() =>
    validateCandidateNativeArguments("/data/panel-bin/yt-dlp", ["--ignore-config", "--version"]),
  ).not.toThrow();
  const whisper = [
    "--host",
    "127.0.0.1",
    "--port",
    "18792",
    "--model",
    "/tmp/codeshell-real-speech/ggml-tiny.en.bin",
    "--inference-path",
    "/v1/audio/transcriptions",
    "--convert",
    "--no-gpu",
    "--threads",
    "2",
  ];
  expect(() =>
    validateCandidateNativeArguments("/workspace/whisper-server", whisper),
  ).not.toThrow();
  for (const [program, args] of [
    ["ffmpeg", ["-i", "https://external.invalid/file", "/tmp/result"]],
    ["ffprobe", ["-version", "-i", "http://127.0.0.1:1"]],
    ["whisper-server", [...whisper, "--host", "0.0.0.0"]],
    ["yt-dlp", ["--ignore-config", "--exec", "sh", "--version"]],
  ])
    expect(() => validateCandidateNativeArguments(`/usr/bin/${program}`, args)).toThrow("refused");
});
