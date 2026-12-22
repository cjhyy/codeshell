import { describe, expect, test } from "bun:test";
import type { CodexDiscoveredModel } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { externalRuntimeModelEntries } from "../main/__fixtures__/external-runtime-models.js";
import type { RuntimeAvailability } from "./external-runtime-availability.js";
import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  ExternalRuntimeModelService,
  runtimeModelEntries,
} from "./external-runtime-model-service.js";

const FIVE_MINUTES = 5 * 60 * 1000;
const installed: RuntimeAvailability[] = [
  { kind: "codex", binary: "codex", path: "/runtime/codex" },
  { kind: "claude-code", binary: "claude", path: "/runtime/claude" },
];
const futureModel: CodexDiscoveredModel = {
  model: "future-model",
  displayName: "Future Model",
  isDefault: true,
};

describe("external runtime model discovery cache", () => {
  test("uses discovered IDs without a code update and keeps other runtimes", async () => {
    let command: string | undefined;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      discover: async (options) => {
        command = options?.command;
        return [
          {
            model: "small-model",
            displayName: "Small Model",
            isDefault: false,
            supportsImages: false,
          },
          futureModel,
        ];
      },
    });
    const entries = await service.list();
    expect(command).toBe("/runtime/codex");
    expect(entries[0]).toMatchObject({
      key: "codex/future-model",
      label: "Codex · Future Model",
      kind: "codex",
      provider: "codex",
      // The CLI did not report modalities; every Codex model accepts images.
      supportsVision: true,
    });
    expect(entries.find((entry) => entry.key === "codex/small-model")?.supportsVision).toBe(false);
    expect(entries.filter((entry) => entry.kind === "codex").map((entry) => entry.key)).toEqual([
      "codex/future-model",
      "codex/small-model",
    ]);
    expect(entries.filter((entry) => entry.kind === "claude-code")).toEqual(
      externalRuntimeModelEntries(["claude-code"]),
    );
  });

  test("uses the supplied native search path for probing and the CLI environment", async () => {
    const path = "/desktop/managed-runtime";
    let probed: string | undefined;
    let inherited: string | undefined;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: (pathValue) => {
        probed = pathValue;
        return installed;
      },
      discover: async (options) => {
        inherited = options?.env?.PATH;
        return [futureModel];
      },
    });
    await service.list(path);
    expect(probed).toBe(path);
    expect(inherited).toBe(path);
  });

  test("shares concurrent requests across windows and refreshes after five minutes", async () => {
    let now = 0;
    let calls = 0;
    let resolve!: (models: CodexDiscoveredModel[]) => void;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      now: () => now,
      discover: () => {
        calls++;
        return new Promise((done) => (resolve = done));
      },
    });
    const firstWindow = service.list();
    const secondWindow = service.list();
    await Promise.resolve();
    expect(calls).toBe(1);
    resolve([futureModel]);
    expect(await firstWindow).toEqual(await secondWindow);
    now = FIVE_MINUTES - 1;
    await service.list();
    expect(calls).toBe(1);
    now = FIVE_MINUTES;
    const refreshed = service.list();
    await Promise.resolve();
    expect(calls).toBe(2);
    resolve([{ ...futureModel, model: "newly-released-model" }]);
    expect((await refreshed)[0]?.key).toBe("codex/newly-released-model");
  });

  test("presentation reads reuse discovery results without starting a process even after expiry", async () => {
    let now = 0;
    let calls = 0;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      now: () => now,
      discover: async () => {
        calls++;
        return [futureModel];
      },
    });
    expect(await service.list("/safe", true)).toEqual(externalRuntimeModelEntries(["codex", "claude-code"]));
    expect(calls).toBe(0);
    const discovered = await service.list("/safe");
    now = FIVE_MINUTES + 1;
    expect(await service.list("/safe", true)).toEqual(discovered);
    expect(calls).toBe(1);
  });

  test("falls back on first failure, throttles retries, and recovers later", async () => {
    let now = 0;
    let calls = 0;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      now: () => now,
      discover: () => {
        calls++;
        if (calls === 1) throw new Error("unsupported method");
        return Promise.resolve([futureModel]);
      },
    });
    expect(await service.list()).toEqual(externalRuntimeModelEntries(["codex", "claude-code"]));
    await service.list();
    expect(calls).toBe(1);
    now = FIVE_MINUTES;
    expect((await service.list())[0]?.key).toBe("codex/future-model");
    expect(calls).toBe(2);
  });

  test("keeps the last successful catalog on a later failure", async () => {
    let now = 0;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      now: () => now,
      discover: async () => {
        if (now > 0) throw new Error("offline");
        return [futureModel];
      },
    });
    const first = await service.list();
    now = FIVE_MINUTES;
    expect(await service.list()).toEqual(first);
  });

  test("a cold presentation read shows the last saved catalog, and so does a failed discovery", async () => {
    const saved = new Map<string, readonly CodexDiscoveredModel[]>();
    const snapshots = {
      read: (id: string) => saved.get(id),
      write: (id: string, models: readonly CodexDiscoveredModel[]) => void saved.set(id, models),
    };
    const options = { isEnabled: () => true, probe: () => installed, snapshots };
    await new ExternalRuntimeModelService({ ...options, discover: async () => [futureModel] }).list();

    let discoveries = 0;
    const restarted = new ExternalRuntimeModelService({
      ...options,
      discover: async () => {
        discoveries++;
        throw new Error("offline");
      },
    });
    expect((await restarted.list("/safe", true))[0]?.key).toBe("codex/future-model");
    expect(discoveries).toBe(0);
    expect((await restarted.list("/safe"))[0]?.key).toBe("codex/future-model");
    expect(discoveries).toBe(1);
  });

  test("respects a successful empty catalog instead of advertising unavailable models", async () => {
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      discover: async () => [],
    });
    expect(await service.list()).toEqual(externalRuntimeModelEntries(["claude-code"]));
  });

  test("does not probe when disabled or discover Codex when its binary is absent", async () => {
    let enabled = false;
    let probes = 0;
    let discoveries = 0;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => enabled,
      probe: () => {
        probes++;
        return [{ kind: "claude-code", binary: "claude", path: "/runtime/claude" }];
      },
      discover: async () => {
        discoveries++;
        return [futureModel];
      },
    });
    expect(await service.list()).toEqual([]);
    expect(probes).toBe(0);
    enabled = true;
    expect(await service.list()).toEqual(externalRuntimeModelEntries(["claude-code"]));
    expect(discoveries).toBe(0);
  });

  test("a different executable gets a fresh catalog", async () => {
    let command = "/first/codex";
    const commands: string[] = [];
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => [{ kind: "codex", binary: "codex", path: command }],
      discover: async (options) => {
        commands.push(options!.command!);
        return [futureModel];
      },
    });
    await service.list();
    command = "/second/codex";
    await service.list();
    expect(commands).toEqual(["/first/codex", "/second/codex"]);
  });

  test("a stale PATH response cannot replace the current catalog", async () => {
    let finishOld!: (models: CodexDiscoveredModel[]) => void;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      discover: async (options) =>
        options?.env?.PATH === "/old" ? new Promise((done) => (finishOld = done)) : [futureModel],
    });
    const old = service.list("/old");
    expect((await service.list("/new"))[0]?.key).toBe("codex/future-model");
    finishOld([{ ...futureModel, model: "stale" }]);
    expect(await old).toEqual([]);
    expect((await service.list("/new"))[0]?.key).toBe("codex/future-model");
  });

  test("a configuration revision replaces pending discovery and its model facts", async () => {
    let revision = "first";
    let finishOld!: (models: CodexDiscoveredModel[]) => void;
    let cancelled: AbortSignal | undefined;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      revision: () => revision,
      discover: (options) => {
        if (revision === "first") {
          cancelled = options?.signal;
          return new Promise((done) => (finishOld = done));
        }
        return Promise.resolve([{ ...futureModel, supportsImages: false }]);
      },
    });
    const old = service.list();
    await Promise.resolve();
    revision = "second";
    expect((await service.list())[0]).toMatchObject({ supportsVision: false });
    expect(cancelled?.aborted).toBe(true);
    finishOld([{ ...futureModel, model: "stale", supportsImages: true }]);
    expect(await old).toEqual([]);
    expect(service.modelSupportsVision("future-model")).toBe(false);
    expect(service.modelSupportsVision("stale")).toBeUndefined();
  });

  test("disabling during discovery hides its eventual result", async () => {
    let enabled = true;
    let resolve!: (models: CodexDiscoveredModel[]) => void;
    const service = new ExternalRuntimeModelService({
      isEnabled: () => enabled,
      probe: () => installed,
      discover: () => new Promise((done) => (resolve = done)),
    });
    const listing = service.list();
    await Promise.resolve();
    enabled = false;
    resolve([futureModel]);
    expect(await listing).toEqual([]);
  });
});

describe("image support a catalog row does not report", () => {
  const codex = builtinExternalRuntimes.get("codex")!;

  test("built-in rows accept images before discovery completes", () => {
    const rows = runtimeModelEntries(codex);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.supportsVision)).toBe(true);
  });

  test("a described runtime without the built-in default stays text-only", () => {
    const local = { ...codex, id: "local-codex", modelVisionDefault: undefined };
    const [row] = runtimeModelEntries(local, [
      { model: "unknown", displayName: "Unknown", isDefault: false },
    ]);
    expect(row?.supportsVision).toBe(false);
  });

  test("cached discovery is read without a CLI and announced once per change", async () => {
    let now = 0;
    let discoveries = 0;
    let announced = 0;
    let models: CodexDiscoveredModel[] = [futureModel];
    const service = new ExternalRuntimeModelService({
      isEnabled: () => true,
      probe: () => installed,
      now: () => now,
      onDiscovered: () => announced++,
      discover: async () => {
        discoveries++;
        return models;
      },
    });
    expect(service.discoveredEntries(codex, "/runtime/codex", "/bin")).toBeUndefined();
    expect(discoveries).toBe(0);

    service.warm(codex, "/runtime/codex", "/bin");
    await service.list("/bin");
    expect(discoveries).toBe(1);
    expect(announced).toBe(1);
    expect(service.discoveredEntries(codex, "/runtime/codex", "/bin")).toEqual([
      expect.objectContaining({ key: "codex/future-model", supportsVision: true }),
    ]);

    // An identical refresh is not a change; a different catalog is.
    now += FIVE_MINUTES;
    await service.list("/bin");
    expect(discoveries).toBe(2);
    expect(announced).toBe(1);
    now += FIVE_MINUTES;
    models = [{ ...futureModel, supportsImages: false }];
    await service.list("/bin");
    expect(announced).toBe(2);
  });
});
