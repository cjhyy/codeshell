import { expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { waitForServiceGroupExit } from "./background-service-process.js";
import {
  BackgroundServiceStore,
  identityStatus,
  identityGroupStatus,
  upgradeLocalServiceIdentity,
  parseLinuxProcessStat,
  linuxGroupStatus,
  createMachineIdentityReader,
  type CommitBoundary,
  type ServiceProcessIdentity,
} from "./background-service-store.js";

const local = { host: "renamed-local", boot: "boot-current", machine: "machine-local" };
const current = { ...local, pid: process.pid, start: "linux-ticks:42" };
const identities = {
  current: () => current,
  status: (identity: ServiceProcessIdentity) => identityStatus(identity, () => current, local),
};

test("machine inspection backs off 60 seconds after failure completion and caches success for life", () => {
  let clock = 0,
    calls = 0;
  const uuid = "01234567-89AB-CDEF-0123-456789ABCDEF";
  const read = createMachineIdentityReader(
    () => {
      calls++;
      if (calls === 1) {
        clock += 2000; // OS timeout consumes time before the failure backoff starts.
        throw Error("inspection timed out");
      }
      return calls === 2 ? "invalid-machine-id" : uuid;
    },
    "darwin",
    () => clock,
  );
  expect(read()).toBeUndefined();
  const tickValues = [];
  for (clock = 2000; clock < 62000; clock += 1000) tickValues.push(read(), read());
  clock = 61999;
  tickValues.push(read());
  expect(tickValues.every((value) => value === undefined)).toBe(true);
  expect(calls).toBe(1);
  let groupInspections = 0;
  expect(
    identityGroupStatus({ ...current, boot: "previous" }, { ...local, machine: read() }, () => {
      groupInspections++;
      return "dead";
    }),
  ).toBe("unknown");
  expect(groupInspections).toBe(0);
  clock = 62000;
  expect(read()).toBeUndefined();
  expect(calls).toBe(2);
  clock = 121999;
  expect(read()).toBeUndefined();
  expect(calls).toBe(2);
  clock = 122000;
  const expected = createHash("sha256").update(`darwin:${uuid.toLowerCase()}`).digest("hex");
  expect(read()).toBe(expected);
  clock = 1e12;
  expect(read()).toBe(expected);
  expect(calls).toBe(3);
});

test("I4 local boot transition proves death before PGID/EPERM inspection; foreign/shared roots never do", () => {
  let calls = 0;
  const eperm = () => {
    calls++;
    return "unknown" as const;
  };
  expect(identityGroupStatus({ ...current, boot: "previous-boot" }, local, eperm)).toBe("dead");
  expect(calls).toBe(0);
  expect(
    identityGroupStatus(
      { ...current, machine: "foreign-machine", boot: "previous-boot" },
      local,
      eperm,
    ),
  ).toBe("unknown");
  expect(
    identityGroupStatus({ ...current, machine: undefined, boot: "previous-boot" }, local, eperm),
  ).toBe("unknown");
  expect(calls).toBe(0);
  expect(identityGroupStatus({ ...current, host: "old-hostname" }, local, eperm)).toBe("unknown");
  expect(calls).toBe(1);
});

test("I5 boot identity survives hostname changes, never infers remote death from local PID absence", () => {
  expect(identityStatus({ ...current, host: "previous-name" }, () => current, local)).toBe("alive");
  expect(
    identityStatus(
      { ...current, host: "previous-name", start: "linux-ticks:41" },
      () => current,
      local,
    ),
  ).toBe("dead");
  expect(
    identityStatus(
      { ...current, boot: "older" },
      () => {
        throw Error("must not inspect old PID");
      },
      local,
    ),
  ).toBe("dead");
  expect(
    identityStatus({ ...current, pid: 2_000_000_000, machine: "remote" }, () => null, local),
  ).toBe("unknown");
  const legacy = { ...current, machine: undefined };
  const upgraded = upgradeLocalServiceIdentity(legacy, local);
  expect(upgraded.machine).toBe(local.machine);
  expect(upgradeLocalServiceIdentity(upgraded, local)).toBe(upgraded);
  const oldLegacy = { ...legacy, boot: "earlier" };
  expect(upgradeLocalServiceIdentity(oldLegacy, local)).toBe(oldLegacy);
});

for (const boundary of [
  "lock-write",
  "lock-file-fsync",
  "lock-stage-fsync",
  "lock-rename",
  "lock-root-fsync",
] as CommitBoundary[]) {
  test(`I5 lock acquisition remains unavailable across ${boundary} failure and retries exact retained ownership`, () => {
    const root = mkdtempSync(join(tmpdir(), "service-lock-fsync-"));
    let fail = true;
    const observed: CommitBoundary[] = [];
    const store = new BackgroundServiceStore(
      root,
      (point) => {
        observed.push(point);
        if (point === boundary && fail) {
          fail = false;
          throw Error("injected crash boundary");
        }
      },
      identities,
    );
    try {
      expect(() => store.acquire()).toThrow("injected crash boundary");
      expect(store.available()).toBe(false);
      if (["lock-rename", "lock-root-fsync"].includes(boundary)) {
        expect(() => store.recover()).toThrow("SERVICE_COORDINATOR_UNAVAILABLE");
        expect(store.available()).toBe(false);
        const owners = readdirSync(join(root, "coordinator.lock"));
        expect(owners).toHaveLength(1);
        expect(
          JSON.parse(readFileSync(join(root, "coordinator.lock", owners[0]!), "utf8")),
        ).toEqual(current);
        expect(() => new BackgroundServiceStore(root, undefined, identities).acquire()).toThrow(
          "SERVICE_COORDINATOR_BUSY",
        );
        store.acquire();
        expect(readdirSync(join(root, "coordinator.lock"))).toEqual(owners);
      } else {
        expect(existsSync(join(root, "coordinator.lock"))).toBe(false);
        expect(readdirSync(root)).toEqual([]);
        store.acquire();
      }
      expect(store.available()).toBe(true);
      store.release();
      expect(existsSync(join(root, "coordinator.lock"))).toBe(false);
      expect(observed[0]).toBe("lock-write");
    } finally {
      store.release();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("I5 successful election persists token, stage and root in order", () => {
  const root = mkdtempSync(join(tmpdir(), "service-lock-order-"));
  const order: CommitBoundary[] = [];
  const store = new BackgroundServiceStore(root, (point) => order.push(point), identities);
  try {
    store.acquire();
    expect(order).toEqual([
      "lock-write",
      "lock-file-fsync",
      "lock-stage-fsync",
      "lock-rename",
      "lock-root-fsync",
    ]);
  } finally {
    store.release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("I5 empty/corrupt owner and ambiguous old-boot legacy token are diagnosed and preserved", () => {
  for (const content of [
    "",
    "{",
    JSON.stringify({ pid: 1 }),
    JSON.stringify({ ...current, machine: undefined, boot: "previous" }),
  ]) {
    const root = mkdtempSync(join(tmpdir(), "service-lock-corrupt-"));
    const lock = join(root, "coordinator.lock"),
      token = "owner-00000000-0000-0000-0000-000000000000.json";
    mkdirSync(lock);
    writeFileSync(join(lock, token), content);
    try {
      const store = new BackgroundServiceStore(root, undefined, identities);
      expect(() => store.acquire()).toThrow(
        content.includes("previous")
          ? "SERVICE_COORDINATOR_LEGACY_LOCALITY_UNCONFIRMED"
          : "SERVICE_COORDINATOR_LOCK_CORRUPT",
      );
      expect(readFileSync(join(lock, token), "utf8")).toBe(content);
      expect(readdirSync(lock)).toEqual([token]);
      expect(store.available()).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("I5 only a proven local old-boot owner can be replaced on the real lock path", () => {
  for (const machine of [local.machine, "foreign-machine"]) {
    const root = mkdtempSync(join(tmpdir(), "service-lock-reboot-"));
    const lock = join(root, "coordinator.lock"),
      token = "owner-00000000-0000-0000-0000-000000000000.json";
    mkdirSync(lock);
    writeFileSync(join(lock, token), JSON.stringify({ ...current, machine, boot: "older" }));
    const store = new BackgroundServiceStore(root, undefined, identities);
    try {
      if (machine === local.machine) {
        store.acquire();
        expect(readdirSync(lock)).not.toContain(token);
        expect(store.available()).toBe(true);
      } else {
        expect(() => store.acquire()).toThrow("SERVICE_COORDINATOR_BUSY");
        expect(readdirSync(lock)).toEqual([token]);
      }
    } finally {
      store.release();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function stat(pid: number, group: number, state: string) {
  const fields = Array.from({ length: 22 }, () => "0");
  fields[0] = state;
  fields[2] = String(group);
  fields[19] = "123";
  return `${pid} (a name with ) parentheses) ${fields.join(" ")}`;
}
test("Linux group death counts terminal zombies, but never hides a live member or restricted /proc", () => {
  const files = new Map([
    ["/proc/100/stat", stat(100, 100, "Z")],
    ["/proc/101/stat", stat(101, 100, "Z")],
    ["/proc/self/stat", stat(process.pid, 999, "R")],
    ["/proc/mounts", "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n"],
  ]);
  const read = (path: string) => {
    const value = files.get(path);
    if (value === undefined) throw Object.assign(Error("gone"), { code: "ENOENT" });
    return value;
  };
  expect(parseLinuxProcessStat(files.get("/proc/100/stat")!)?.state).toBe("Z");
  expect(linuxGroupStatus(100, read, () => ["100", "101"])).toBe("dead");
  files.set("/proc/101/stat", stat(101, 100, "S"));
  expect(linuxGroupStatus(100, read, () => ["100", "101"])).toBe("alive");
  files.set("/proc/mounts", "proc /proc proc rw,hidepid=2 0 0\n");
  expect(linuxGroupStatus(100, read, () => ["100"])).toBe("unknown");
});

test("Linux terminal confirmation sees a child forked between membership enumeration and stat", () => {
  let scans = 0;
  const read = (path: string) => {
    if (path === "/proc/mounts") return "proc /proc proc rw,nosuid,nodev,noexec 0 0\n";
    if (path === "/proc/self/stat") return stat(process.pid, 999, "R");
    if (path === "/proc/100/stat") return stat(100, 100, "Z");
    if (path === "/proc/101/stat") return stat(101, 100, "Z");
    if (path === "/proc/102/stat") return stat(102, 100, "S");
    throw Error(`unexpected read ${path}`);
  };
  // 101 forks 102 immediately after the first listing, then becomes terminal
  // before its stat is read. A one-pass scan incorrectly reported death.
  expect(
    linuxGroupStatus(100, read, () => (++scans === 1 ? ["100", "101"] : ["100", "101", "102"])),
  ).toBe("alive");
  expect(scans).toBe(2);
  scans = 0;
  expect(linuxGroupStatus(100, read, () => (++scans === 1 ? ["100", "101"] : ["100"]))).toBe(
    "unknown",
  );
  expect(scans).toBe(2);
});

function linuxProcFixture(extraRead: () => string) {
  return (path: string) => {
    if (path === "/proc/mounts") return "proc /proc proc rw,nosuid,nodev,noexec 0 0\n";
    if (path === "/proc/self/stat") return stat(process.pid, 999, "R");
    if (path === "/proc/100/stat") return stat(100, 100, "Z");
    if (path === "/proc/101/stat") return stat(101, 100, "X");
    if (path === "/proc/102/stat") return extraRead();
    throw Error(`unexpected read ${path}`);
  };
}

test("Linux scan confirms terminal group despite an unrelated PID disappearing after enumeration", () => {
  for (const code of ["ENOENT", "ESRCH"]) {
    let reads = 0;
    const read = linuxProcFixture(() => {
      reads++;
      // Opening/reading a listed PID races its exit. A failed stat is not an
      // arbitrary visibility error: the kernel reports this exact task gone.
      throw Object.assign(Error("task disappeared"), { code });
    });
    expect(linuxGroupStatus(100, read, () => ["100", "101", "102"])).toBe("dead");
    expect(reads).toBe(2); // Both complete membership passes still run.
  }
});

test("Linux empty stat is re-observed once and only confirmed absence may be ignored", () => {
  let reads = 0;
  const disappeared = linuxProcFixture(() => {
    if (++reads === 1) return "";
    throw Object.assign(Error("task disappeared"), { code: "ESRCH" });
  });
  expect(linuxGroupStatus(100, disappeared, () => ["100", "101", "102"])).toBe("dead");
  expect(reads).toBe(3);

  reads = 0;
  const live = linuxProcFixture(() => (++reads === 1 ? "" : stat(102, 100, "S")));
  expect(linuxGroupStatus(100, live, () => ["100", "101", "102"])).toBe("alive");
  expect(reads).toBe(2);
});

test("Linux stable malformed stat, permissions and namespace uncertainty cannot prove group death", () => {
  for (const body of ["", "not a stat", stat(103, 100, "Z")]) {
    let reads = 0;
    const read = linuxProcFixture(() => {
      reads++;
      return body;
    });
    expect(linuxGroupStatus(100, read, () => ["100", "101", "102"])).toBe("unknown");
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(2);
  }
  for (const code of ["EPERM", "EACCES", "EIO"]) {
    const read = linuxProcFixture(() => {
      throw Object.assign(Error("inspection unavailable"), { code });
    });
    expect(linuxGroupStatus(100, read, () => ["100", "101", "102"])).toBe("unknown");
  }
  const read = linuxProcFixture(() => stat(102, 999, "S"));
  expect(
    linuxGroupStatus(
      100,
      (path) => (path === "/proc/self/stat" ? stat(process.pid + 1, 999, "R") : read(path)),
      () => ["100", "101", "102"],
    ),
  ).toBe("unknown");
  expect(
    linuxGroupStatus(100, read, () => {
      throw Object.assign(Error("listing denied"), { code: "EPERM" });
    }),
  ).toBe("unknown");
});

test("owned-group death barrier keeps its completed proof instead of rescanning unrelated PID churn", async () => {
  let observations = 0,
    clock = 0;
  const inspect = () => {
    observations++;
    return linuxGroupStatus(
      100,
      linuxProcFixture(() => {
        if (observations === 2) throw Object.assign(Error("task disappeared"), { code: "ESRCH" });
        return ""; // An unrelated incomplete stat prevents these other scans.
      }),
      () => ["100", "101", "102"],
    );
  };
  expect(
    await waitForServiceGroupExit(
      100,
      3,
      inspect,
      () => clock,
      async () => {
        clock++;
      },
    ),
  ).toBe(true);
  expect(observations).toBe(2);
  expect(inspect()).toBe("unknown"); // Exactly the old fixture's failing second query.
});

test("reacquiring retained lock ownership cannot clear an uncertain record commit", () => {
  const root = mkdtempSync(join(tmpdir(), "service-record-poison-"));
  const store = new BackgroundServiceStore(
    root,
    (point) => {
      if (point === "rename") throw Error("record rename uncertainty");
    },
    identities,
  );
  try {
    store.acquire();
    const key = store.key({ appId: "test", projectPath: "/owned", name: "market" });
    expect(() => store.commit(key, { format: "panel.background-service/1" })).toThrow(
      "record rename uncertainty",
    );
    expect(store.available()).toBe(false);
    store.acquire();
    expect(store.available()).toBe(false);
    expect(() => store.commit(key, { format: "panel.background-service/1" })).toThrow(
      "SERVICE_COORDINATOR_UNAVAILABLE",
    );
  } finally {
    store.release();
    rmSync(root, { recursive: true, force: true });
  }
});

function ownedStore(fault?: (point: CommitBoundary) => void) {
  const root = mkdtempSync(join(tmpdir(), "service-record-write-"));
  const store = new BackgroundServiceStore(root, fault, identities);
  store.acquire();
  const key = store.key({ appId: "test", projectPath: "/owned", name: "market" });
  return { root, store, key };
}

test("record reads reject an oversized file without reading past the 5 MiB budget", () => {
  const { root, store, key } = ownedStore();
  const read = fs.readFileSync;
  let largest = 0;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const value = read(...args);
    largest = Math.max(largest, value.length);
    return value;
  }) as typeof read);
  try {
    const record = JSON.stringify({ format: "panel.background-service/1" });
    writeFileSync(join(root, `${key}.json`), record + " ".repeat(6 * 1024 * 1024));
    expect(() => store.read(key)).toThrow("SERVICE_RECORD_TOO_LARGE");
    expect(largest).toBeLessThanOrEqual(5 * 1024 * 1024 + 1);
    writeFileSync(join(root, `${key}.json`), record);
    expect(store.read(key)).toEqual({ format: "panel.background-service/1" });
  } finally {
    spy.mockRestore();
    store.release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed record commit reports its first failure and removes only its own temporary file", () => {
  let armed = false;
  const { root, store, key } = ownedStore((point) => {
    if (point === "write" && armed) throw Error("record write fault");
  });
  const close = fs.closeSync;
  const spy = spyOn(fs, "closeSync").mockImplementation((fd: number) => {
    close(fd);
    if (armed) throw Error("close fault");
  });
  try {
    store.commit(key, { format: "panel.background-service/1" });
    armed = true;
    expect(() => store.commit(key, { format: "panel.background-service/1" })).toThrow(
      "record write fault",
    );
    expect(store.available()).toBe(false);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    armed = false;
    spy.mockRestore();
    store.release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record commit never removes a same-name temporary file it did not create", () => {
  const fixed = "00000000-0000-4000-8000-0000000000ff";
  const { root, store, key } = ownedStore();
  try {
    store.commit(key, { format: "panel.background-service/1" });
    const foreign = join(root, `.${key}-${fixed}.tmp`);
    writeFileSync(foreign, "foreign");
    const uuid = spyOn(crypto, "randomUUID").mockReturnValue(fixed as never);
    try {
      expect(() => store.commit(key, { format: "panel.background-service/1" })).toThrow(
        expect.objectContaining({ code: "EEXIST" }),
      );
    } finally {
      uuid.mockRestore();
    }
    expect(readFileSync(foreign, "utf8")).toBe("foreign");
    expect(store.read(key)).toEqual({ format: "panel.background-service/1" });
  } finally {
    store.release();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [point, message] of [
  ["file-fsync", "replaced"],
  ["write", "record write fault"],
] as const) {
  test(`a record commit never publishes or removes a staging file replaced at ${point}`, () => {
    const fixed = "00000000-0000-4000-8000-0000000000ff";
    let armed = false;
    let temp = "";
    const { root, store, key } = ownedStore((boundary) => {
      if (!armed || boundary !== point) return;
      writeFileSync(`${temp}.next`, "replacement");
      fs.renameSync(`${temp}.next`, temp);
      if (boundary === "write") throw Error("record write fault");
    });
    temp = join(root, `.${key}-${fixed}.tmp`);
    const record = { format: "panel.background-service/1" };
    try {
      store.commit(key, record);
      const before = readFileSync(join(root, `${key}.json`), "utf8");
      armed = true;
      const uuid = spyOn(crypto, "randomUUID").mockReturnValue(fixed as never);
      try {
        expect(() => store.commit(key, record)).toThrow(message);
      } finally {
        uuid.mockRestore();
      }
      expect(store.available()).toBe(false);
      expect(readFileSync(temp, "utf8")).toBe("replacement");
      expect(readFileSync(join(root, `${key}.json`), "utf8")).toBe(before);
    } finally {
      store.release();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("lock owner reads stop at 8 KiB when the token grows after its size check", () => {
  const root = mkdtempSync(join(tmpdir(), "service-owner-grow-"));
  const first = new BackgroundServiceStore(root, undefined, identities);
  const second = new BackgroundServiceStore(root, undefined, identities);
  try {
    first.acquire();
    const lock = join(root, "coordinator.lock");
    const [token] = readdirSync(lock);
    const owner = join(lock, token!);
    // Grow right after whichever size check the reader makes (path or descriptor).
    const target = fs.statSync(owner);
    let grown = false;
    const grow = <T extends { ino: number }>(info: T, matches: boolean): T => {
      if (!grown && matches) {
        grown = true;
        fs.appendFileSync(owner, " ".repeat(16 * 1024));
      }
      return info;
    };
    const lstat = fs.lstatSync;
    const fstat = fs.fstatSync;
    const spies = [
      spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof lstat>) =>
        grow(lstat(...args) as fs.Stats, args[0] === owner)) as typeof lstat),
      spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fstat>) => {
        const info = fstat(...args) as fs.Stats;
        return grow(info, info.ino === target.ino);
      }) as typeof fstat),
    ];
    try {
      expect(() => second.acquire()).toThrow("SERVICE_COORDINATOR_LOCK_CORRUPT");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(grown).toBe(true);
  } finally {
    second.release();
    first.release();
    rmSync(root, { recursive: true, force: true });
  }
});
