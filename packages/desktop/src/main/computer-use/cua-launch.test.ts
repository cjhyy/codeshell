import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { computerUseRig } from "./cua-driver-double.fixture.js";

test("an application is launched with web links, folders and documents, and nothing else", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "cs-launch-")));
  const at = (name: string) => join(folder, name);
  for (const name of ["notes.txt", "my report.PDF", "setup.command", "tool"])
    writeFileSync(at(name), "");
  writeFileSync(at("executable.txt"), "", { mode: 0o755 });
  mkdirSync(at("Other.app"));
  // An application needs no telling name.
  for (const name of ["Unnamed", "named.txt"])
    mkdirSync(join(at(name), "Contents", "MacOS"), { recursive: true });
  symlinkSync("setup.command", at("linked.txt"));
  symlinkSync("notes.txt", at("linked"));
  const rig = await computerUseRig();
  try {
    const client = await rig.connect();
    const launch = (...urls: unknown[]) => client.call("launch_app", { name: "Finder", urls });
    for (const other of [
      at("setup.command"),
      ...(process.platform === "win32" ? [] : [at("executable.txt")]),
      pathToFileURL(at("setup.command")).href,
      `${pathToFileURL(at("setup.command")).href}?a.txt`,
      at("linked.txt"),
      at("Other.app"),
      at("Unnamed"),
      at("named.txt"),
      at("tool"),
      at("missing.txt"),
      "notes.txt",
      "ssh://example.com",
      "",
      7,
    ])
      expect((await launch(folder, other)).error?.code).toBe(-32602);
    expect(rig.did("launch_app")).toEqual([]);

    const report = pathToFileURL(at("my report.PDF")).href;
    const link = "https://example.com/a?b=c";
    expect(
      (await launch(folder, at("notes.txt"), at("linked"), report, link)).error,
    ).toBeUndefined();
    // What was looked at is what the driver opens, however it was written.
    const opened = [folder, at("notes.txt"), at("notes.txt"), at("my report.PDF"), link];
    expect(rig.did("launch_app")).toEqual([opened]);

    expect((await client.call("launch_app", { name: "Finder" })).result?.isError).toBeUndefined();
    expect(rig.did("launch_app")).toHaveLength(2);
  } finally {
    await rig.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);
