import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDockerProjectProvider,
  DEFAULT_PROJECT_RUNTIME_IMAGE,
  PROJECT_RUNTIME_LABEL,
  PROJECT_RUNTIME_SHUTDOWN_MS,
  type DockerCommandResult,
} from "./docker-provider.js";
import type { ProjectRuntimeRecord } from "./types.js";

const installationId = "11111111-1111-4111-8111-111111111111";
const project: ProjectRuntimeRecord = {
  id: "22222222-2222-4222-8222-222222222222",
  ownerId: "owner-one",
  generation: 1,
  runtimeUsername: "project-admin",
  runtimePassword: "only-this-project-" + "x".repeat(32),
};
const origin = { publicOrigin: "https://codeshell.example" };
const temporary: string[] = [];
const providers: ReturnType<typeof createDockerProjectProvider>[] = [];
afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()));
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function fakeDocker() {
  const commands: string[][] = [];
  const containers = new Map<string, any>();
  const networks = new Map<string, any>();
  const volumes = new Map<string, any>();
  let imageExists = true;
  let daemonAvailable = true;
  let stopDelay = 0;
  const ok = (stdout = ""): DockerCommandResult => ({ stdout, stderr: "", exitCode: 0 });
  const values = (args: string[], flag: string) =>
    args.flatMap((value, index) => (value === flag ? [args[index + 1]!] : []));
  const command = async (args: string[]): Promise<DockerCommandResult> => {
    commands.push([...args]);
    if (args[0] === "info")
      return daemonAvailable ? ok('"27"') : { stdout: "", stderr: "unavailable", exitCode: 1 };
    if (args[0] === "image")
      return imageExists ? ok("[]") : { stdout: "", stderr: "No such image", exitCode: 1 };
    const map = args[0] === "container" ? containers : args[0] === "network" ? networks : volumes;
    if (args[1] === "inspect") {
      const entry = map.get(args[2]!);
      return entry
        ? ok(JSON.stringify([entry]))
        : { stdout: "", stderr: `No such ${args[0]}`, exitCode: 1 };
    }
    if (args[1] === "create") {
      const name = args[0] === "container" ? values(args, "--name")[0]! : args.at(-1)!;
      const labels = Object.fromEntries(
        values(args, "--label").map((value) => {
          const equal = value.indexOf("=");
          return [value.slice(0, equal), value.slice(equal + 1)];
        }),
      );
      map.set(
        name,
        args[0] === "container"
          ? {
              Id: name,
              Config: { Labels: labels },
              State: { Running: false },
              NetworkSettings: {
                Ports: { "8790/tcp": [{ HostIp: "127.0.0.1", HostPort: "49155" }] },
              },
            }
          : { Name: name, Labels: labels },
      );
      return ok(name);
    }
    const name = args.at(-1)!;
    if (args[1] === "start") {
      map.get(name).State.Running = true;
      return ok(name);
    }
    if (args[1] === "stop") {
      await new Promise((resolve) => setTimeout(resolve, stopDelay));
      map.get(name).State.Running = false;
      return ok(name);
    }
    if (args[1] === "rm") {
      map.delete(name);
      return ok(name);
    }
    throw new Error(`Unexpected fake Docker command: ${args.join(" ")}`);
  };
  return {
    commands,
    containers,
    networks,
    volumes,
    command,
    values,
    setImage: (value: boolean) => {
      imageExists = value;
    },
    setDaemon: (value: boolean) => {
      daemonAvailable = value;
    },
    delayStop: (milliseconds: number) => {
      stopDelay = milliseconds;
    },
  };
}

async function fixture(extra: Record<string, unknown> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "codeshell-project-provider-"));
  temporary.push(dataDir);
  const docker = fakeDocker();
  const provider = createDockerProjectProvider({
    installationId,
    dataDir,
    command: docker.command,
    healthCheck: async () => true,
    ...extra,
  });
  providers.push(provider);
  return { dataDir, docker, provider };
}

test("trusted resource configuration reaches actual container create arguments", async () => {
  const { provider, docker } = await fixture({ limits: { memoryMb: 1024, cpus: 1, pids: 256 } });
  await provider.ensure(project, origin);
  const args = docker.commands.find((entry) => entry[0] === "container" && entry[1] === "create")!;
  expect(docker.values(args, "--memory")).toEqual(["1024m"]);
  expect(docker.values(args, "--memory-swap")).toEqual(["1024m"]);
  expect(docker.values(args, "--cpus")).toEqual(["1"]);
  expect(docker.values(args, "--pids-limit")).toEqual(["256"]);
});

test("project start creates separate labelled volumes/network, bounded non-root container and one read-only secret mount", async () => {
  const { provider, docker, dataDir } = await fixture();
  const result = await provider.ensure(project, origin);
  expect(result).toEqual({
    url: "http://127.0.0.1:49155",
    username: project.runtimeUsername,
    password: project.runtimePassword,
    generation: 1,
  });
  const args = docker.commands.find((entry) => entry[0] === "container" && entry[1] === "create")!;
  for (const value of [
    "--read-only",
    "--init",
    "ALL",
    "no-new-privileges:true",
    "1000:1000",
    "127.0.0.1::8790",
    "2048m",
    "256",
    "2",
    DEFAULT_PROJECT_RUNTIME_IMAGE,
  ])
    expect(args).toContain(value);
  expect(docker.values(args, "--env")).toEqual([
    "HOME=/data/home",
    "CODE_SHELL_HOME=/data/home/.code-shell",
    "NPM_CONFIG_CACHE=/data/home/.npm",
    "NPM_CONFIG_PREFIX=/data/home/.local",
    "PATH=/data/panel-bin:/data/home/.local/bin:/data/home/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "PYTHONUSERBASE=/data/home/.local",
    "PIP_CACHE_DIR=/data/home/.cache/pip",
  ]);
  const mounts = docker.values(args, "--mount");
  expect(mounts).toHaveLength(3);
  expect(mounts.filter((value) => value.startsWith("type=volume,"))).toHaveLength(2);
  expect(mounts.find((value) => value.startsWith("type=bind,"))).toBe(
    `type=bind,source=${dataDir}/project-runtime-secrets/${project.id}/runtime.json,target=/run/codeshell-project.json,readonly`,
  );
  expect(args.join(" ")).not.toContain(project.runtimePassword);
  expect(args.join(" ")).not.toContain("docker.sock");
  expect(docker.networks.size).toBe(1);
  expect(docker.volumes.size).toBe(2);
  const directory = join(dataDir, "project-runtime-secrets", project.id);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  expect((await stat(join(directory, "runtime.json"))).mode & 0o777).toBe(0o444);
  expect(JSON.parse(await readFile(join(directory, "runtime.json"), "utf8"))).toMatchObject({
    projectId: project.id,
    password: project.runtimePassword,
    publicOrigin: origin.publicOrigin,
    publicPathPrefix: `/p/${project.id}`,
  });
});

test("parallel starts share one pending creation and different generation requests cannot join it", async () => {
  let ready = (): void => {};
  const health = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const { provider, docker } = await fixture({
    healthCheck: async () => {
      await health;
      return true;
    },
  });
  const first = provider.ensure(project, origin);
  const second = provider.ensure({ ...project }, origin);
  expect(first).toBe(second);
  await expect(provider.ensure({ ...project, generation: 2 }, origin)).rejects.toThrow(
    "Another project generation",
  );
  ready();
  await Promise.all([first, second]);
  expect(
    docker.commands.filter((args) => args[0] === "container" && args[1] === "create"),
  ).toHaveLength(1);
});

test("stop preserves volumes; next generation reuses them and replaces only the stopped container", async () => {
  const { provider, docker } = await fixture();
  expect(await provider.status(project)).toEqual({ state: "missing" });
  await provider.ensure(project, origin);
  await expect(provider.ensure({ ...project, generation: 2 }, origin)).rejects.toThrow(
    "different project generation is still running",
  );
  expect((await provider.status(project)).state).toBe("running");
  await provider.stop(project);
  expect(await provider.status(project)).toEqual({ state: "stopped" });
  const names = [...docker.volumes.keys()];
  const result = await provider.ensure({ ...project, generation: 2 }, origin);
  expect(result.generation).toBe(2);
  expect([...docker.volumes.keys()]).toEqual(names);
  expect(
    docker.commands.filter((args) => args[0] === "volume" && args[1] === "create"),
  ).toHaveLength(2);
  expect(docker.commands.filter((args) => args[1] === "rm")).toHaveLength(1);
  expect(docker.commands.find((args) => args[1] === "rm")![0]).toBe("container");
});

test("labels guard every existing container, volume and network before mutations", async () => {
  for (const kind of ["container", "network", "volume"] as const) {
    const { provider, docker } = await fixture();
    await provider.ensure(project, origin);
    await provider.stop(project);
    if (kind !== "container") docker.containers.clear();
    const map =
      kind === "container"
        ? docker.containers
        : kind === "network"
          ? docker.networks
          : docker.volumes;
    const entry = [...map.values()][0];
    const labels = entry.Config?.Labels ?? entry.Labels;
    labels[`${PROJECT_RUNTIME_LABEL}.installation`] = "another-installation";
    docker.commands.length = 0;
    await expect(provider.ensure(project, origin)).rejects.toThrow("identity does not match");
    expect(docker.commands.some((args) => ["rm", "start", "stop"].includes(args[1]!))).toBe(false);
    if (kind === "container") {
      await expect(provider.stop(project)).rejects.toThrow("identity does not match");
      await expect(provider.status(project)).rejects.toThrow("identity does not match");
    }
  }
});

test("project owner mismatch cannot inspect or stop an existing runtime", async () => {
  const { provider, docker } = await fixture();
  await provider.ensure(project, origin);
  const foreign = { ...project, ownerId: "other-owner" };
  await expect(provider.stop(foreign)).rejects.toThrow("identity does not match");
  await expect(provider.status(foreign)).rejects.toThrow("identity does not match");
  expect([...docker.containers.values()][0].State.Running).toBe(true);
});

test("stop cancels an in-flight readiness check and cannot leave the runtime running", async () => {
  let entered = (): void => {};
  const began = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { provider, docker } = await fixture({
    healthCheck: () => {
      entered();
      return new Promise(() => {});
    },
  });
  const starting = provider.ensure(project, origin);
  const rejection = starting.catch((error) => error);
  await began;
  await provider.stop(project);
  expect((await rejection).message).toContain("cancelled or timed out");
  expect([...docker.containers.values()][0].State.Running).toBe(false);
  expect(await provider.status(project)).toEqual({ state: "stopped" });
});

test("availability reports stopped Docker and missing image without pulling or starting anything", async () => {
  const { provider, docker } = await fixture();
  docker.setDaemon(false);
  expect(await provider.availability()).toMatchObject({ available: false });
  docker.setDaemon(true);
  docker.setImage(false);
  expect(await provider.availability()).toMatchObject({
    available: false,
    error: expect.stringContaining(DEFAULT_PROJECT_RUNTIME_IMAGE),
  });
  await expect(provider.ensure(project, origin)).rejects.toThrow("build it before starting");
  expect(
    docker.commands.some((args) => ["pull", "run", "create", "start"].includes(args[1]!)),
  ).toBe(false);
  docker.setImage(true);
  expect(await provider.availability()).toEqual({ available: true });
});

test("commands have a deadline and provider close cancels pending commands without deleting volumes", async () => {
  const first = await fixture({ commandTimeoutMs: 20, command: () => new Promise(() => {}) });
  const before = Date.now();
  expect(await first.provider.availability()).toMatchObject({ available: false });
  expect(Date.now() - before).toBeLessThan(1000);
  const second = await fixture({ command: () => new Promise(() => {}) });
  const starting = second.provider.ensure(project, origin);
  const rejection = starting.catch((error) => error);
  await second.provider.close();
  expect((await rejection).message).toContain("cancelled or timed out");
  expect(second.docker.commands).toEqual([]);
});

test("a container published outside loopback is never returned as a project connection", async () => {
  const { provider, docker } = await fixture();
  await provider.ensure(project, origin);
  [...docker.containers.values()][0].NetworkSettings.Ports["8790/tcp"][0].HostIp = "0.0.0.0";
  await expect(provider.ensure(project, origin)).rejects.toThrow("loopback");
  await expect(provider.status(project)).rejects.toThrow("loopback");
});

test("startup timeout stops the failed generation without deleting any persistent resource", async () => {
  const { provider, docker } = await fixture({
    startupTimeoutMs: 50,
    healthCheck: () => new Promise(() => {}),
  });
  await expect(provider.ensure(project, origin)).rejects.toThrow("cancelled or timed out");
  expect([...docker.containers.values()][0].State.Running).toBe(false);
  expect(docker.volumes.size).toBe(2);
  expect(docker.commands.some((args) => args[1] === "rm")).toBe(false);
});

test("a stopping runtime gets longer to finish than its own entry takes to give up", async () => {
  const running = await fixture();
  await running.provider.ensure(project, origin);
  await running.provider.stop(project);
  const starting = await fixture({
    healthCheck: async () => {
      void starting.provider.stop(project);
      return false;
    },
  });
  await expect(starting.provider.ensure(project, origin)).rejects.toThrow("cancelled");
  for (const { commands, values } of [running.docker, starting.docker]) {
    const stops = commands.filter((args) => args[1] === "stop");
    expect(stops).toHaveLength(1);
    expect(Number(values(stops[0]!, "--time")[0]) * 1000).toBeGreaterThan(
      PROJECT_RUNTIME_SHUTDOWN_MS,
    );
  }
});

test("a stop may take its whole grace, however short the deadline of other commands is", async () => {
  const { provider, docker } = await fixture({ commandTimeoutMs: 50 });
  await provider.ensure(project, origin);
  docker.delayStop(300);
  await provider.stop(project);
  expect([...docker.containers.values()][0].State.Running).toBe(false);
});

test("a never-started project can be inspected or stopped without invoking Docker", async () => {
  const { provider, docker } = await fixture();
  const fresh = { ...project, generation: 0 };
  expect(await provider.status(fresh)).toEqual({ state: "missing" });
  await provider.stop(fresh);
  expect(docker.commands).toEqual([]);
  expect(() => provider.ensure(fresh, origin)).toThrow("generation must be allocated");
});

test("remote Link deployment configuration reaches only the private project secret and changes container identity", async () => {
  const remoteLink = {
    issuer: "https://link.example",
    clientId: "project-client",
    clientSecret: "private-downstream-client",
    redirectUri: origin.publicOrigin + "/link/callback",
  };
  const { provider, docker, dataDir } = await fixture({ remoteLink });
  await provider.ensure(project, origin);
  const first = [...docker.containers.values()][0].Config.Labels[
    `${PROJECT_RUNTIME_LABEL}.configuration`
  ];
  expect(
    JSON.parse(
      await readFile(join(dataDir, "project-runtime-secrets", project.id, "runtime.json"), "utf8"),
    ).remoteLink,
  ).toEqual(remoteLink);
  expect(JSON.stringify(docker.commands)).not.toContain(remoteLink.clientSecret);
  remoteLink.clientId = "changed-client";
  await expect(provider.ensure(project, origin)).rejects.toThrow("still running");
  await provider.stop(project);
  await provider.ensure(project, origin);
  expect(
    [...docker.containers.values()][0].Config.Labels[`${PROJECT_RUNTIME_LABEL}.configuration`],
  ).not.toBe(first);
});

test("operator seccomp is snapshotted, privately copied and changes runtime identity without losing volumes", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "codeshell-seccomp-source-"));
  temporary.push(sourceRoot);
  const source = join(sourceRoot, "profile.json");
  const original = { defaultAction: "SCMP_ACT_ERRNO", syscalls: [] };
  await writeFile(source, JSON.stringify(original));
  const first = await fixture({ seccompProfile: source });
  await writeFile(source, "invalid modified source");
  await first.provider.ensure(project, origin);
  const create = first.docker.commands.find(
    (args) => args[0] === "container" && args[1] === "create",
  )!;
  const security = first.docker.values(create, "--security-opt");
  expect(security).toContain("no-new-privileges:true");
  const copied = security.find((value) => value.startsWith("seccomp="))!.slice(8);
  expect(copied).toStartWith(join(first.dataDir, "project-runtime-security"));
  expect(copied).not.toBe(source);
  expect(JSON.parse(await readFile(copied, "utf8"))).toEqual(original);
  expect((await stat(copied)).mode & 0o777).toBe(0o400);
  expect(create).toContain("ALL");
  expect(create).toContain("--read-only");
  expect(create).not.toContain("--privileged");
  const names = [...first.docker.volumes.keys()];
  const changed = { ...original, syscalls: [{ names: ["unshare"], action: "SCMP_ACT_ALLOW" }] };
  await writeFile(source, JSON.stringify(changed));
  const second = createDockerProjectProvider({
    installationId,
    dataDir: first.dataDir,
    command: first.docker.command,
    healthCheck: async () => true,
    seccompProfile: source,
  });
  providers.push(second);
  await expect(second.ensure(project, origin)).rejects.toThrow("still running");
  await second.stop(project);
  await second.ensure(project, origin);
  expect([...first.docker.volumes.keys()]).toEqual(names);
  expect(
    first.docker.commands.filter((args) => args[0] === "container" && args[1] === "rm"),
  ).toHaveLength(1);
  const last = first.docker.commands
    .filter((args) => args[0] === "container" && args[1] === "create")
    .at(-1)!;
  const nextPath = first.docker
    .values(last, "--security-opt")
    .find((value) => value.startsWith("seccomp="))!
    .slice(8);
  expect(nextPath).not.toBe(copied);
  expect(JSON.parse(await readFile(nextPath, "utf8"))).toEqual(changed);
});

test("invalid operator security configuration cannot fall back to Docker defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codeshell-invalid-seccomp-"));
  temporary.push(directory);
  const path = join(directory, "profile.json");
  for (const contents of [
    "unconfined",
    '{"secret":"do-not-echo"}',
    JSON.stringify({ defaultAction: "SCMP_ACT_ALLOW", syscalls: [] }),
    "x".repeat(1024 * 1024 + 1),
  ]) {
    await writeFile(path, contents);
    const docker = fakeDocker();
    expect(() =>
      createDockerProjectProvider({
        installationId,
        dataDir: directory,
        command: docker.command,
        seccompProfile: path,
      }),
    ).toThrow("deny-by-default");
    expect(docker.commands).toEqual([]);
  }
  await expect(fixture({ seccompProfile: directory })).rejects.toThrow("regular JSON");
});

test.skipIf(process.platform === "win32")(
  "security configuration rejects symlink sources and redirected private storage",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "codeshell-seccomp-symlink-"));
    temporary.push(root);
    const file = join(root, "profile.json"),
      link = join(root, "linked.json");
    await writeFile(file, JSON.stringify({ defaultAction: "SCMP_ACT_ERRNO", syscalls: [] }));
    await symlink(file, link);
    await expect(fixture({ seccompProfile: link })).rejects.toThrow("regular JSON");
    const f = await fixture({ seccompProfile: file });
    await symlink(root, join(f.dataDir, "project-runtime-security"));
    await expect(f.provider.ensure(project, origin)).rejects.toThrow(
      "Unsafe project runtime security directory",
    );
    expect(f.docker.containers.size).toBe(0);
  },
);

test("account model is a managed default, survives control restart and yields to project settings", async () => {
  const { SettingsManager } = await import("@cjhyy/code-shell-core");
  const { createProjectModelAccess } = await import("./account-model.js");
  const { provider, docker, dataDir } = await fixture({ projectModel: createProjectModelAccess() });
  await provider.ensure(project, origin);
  const args = docker.commands.find((entry) => entry[0] === "container" && entry[1] === "create")!;
  const path = join(dataDir, "project-runtime-secrets", project.id, "account-model.json");
  expect(args).toContain(
    "type=bind,source=" + path + ",target=/data/home/.code-shell/settings.managed.json,readonly",
  );
  const raw = await readFile(path, "utf8");
  expect(raw).not.toContain(project.runtimePassword);
  expect(args.join(" ")).not.toContain(JSON.parse(raw).credentials[0].apiKey);
  await writeFile(join(dataDir, "settings.managed.json"), raw);
  const read = () => new SettingsManager(dataDir, "full", true, dataDir).get();
  const config = read();
  expect(config.defaults.text).toBe("codeshell-account");
  expect(config.modelConnections[0]?.baseUrl).toBe(
    origin.publicOrigin + "/p/" + project.id + "/api/v1/account-model",
  );
  const token = config.credentials[0]!.apiKey!;
  const restart = createProjectModelAccess();
  expect(restart.matches(project.id, project.generation, project.runtimePassword, token)).toBe(
    true,
  );
  expect(restart.matches(project.id, project.generation + 1, project.runtimePassword, token)).toBe(
    false,
  );
  await writeFile(
    join(dataDir, "settings.json"),
    JSON.stringify({
      defaults: { text: "mine" },
      modelConnections: [{ id: "mine", tag: "text", model: "model", catalogId: "custom" }],
    }),
  );
  expect(read().defaults.text).toBe("mine");
  expect(read().modelConnections.map((item) => item.id)).toEqual(["mine", "codeshell-account"]);
  await writeFile(join(dataDir, "settings.json"), JSON.stringify({ modelConnections: [] }));
  expect(read().defaults.text).toBe("codeshell-account");
  expect(read().modelConnections.map((item) => item.id)).toEqual(["codeshell-account"]);
});
