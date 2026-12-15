// Test only. Lets the Seatbelt scenarios run on a host that has no Mach-O
// /bin/cat and no /usr/bin/sandbox-exec, by giving a private copy of the
// Seatbelt module synthetic stand-ins for those two system files. Nothing here
// is run: the stand-ins are header bytes that the boundary only stats and reads.
import { plugin } from "bun";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { present, setVisible } from "./acp-system-files-fs.js";

const ARM64 = 0x0100000c;

function padded(text: string) {
  const bytes = Buffer.from(text + "\0");
  return Buffer.concat([bytes, Buffer.alloc((8 - (bytes.length % 8)) % 8)]);
}

/** A syntactically valid, never-executed 64-bit Mach-O header. */
export function machO({
  cpu = ARM64,
  filetype = 2,
  dylinker = "/usr/lib/dyld", // "" omits the loader command
  dylibs = ["/usr/lib/libSystem.B.dylib"],
} = {}) {
  const commands: Buffer[] = [];
  if (dylinker) {
    const name = padded(dylinker);
    const head = Buffer.alloc(12);
    head.writeUInt32LE(0xe, 0);
    head.writeUInt32LE(12 + name.length, 4);
    head.writeUInt32LE(12, 8);
    commands.push(head, name);
  }
  for (const dylib of dylibs) {
    const name = padded(dylib);
    const head = Buffer.alloc(24);
    head.writeUInt32LE(0xc, 0);
    head.writeUInt32LE(24 + name.length, 4);
    head.writeUInt32LE(24, 8);
    commands.push(head, name);
  }
  const body = Buffer.concat(commands);
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(cpu, 4);
  header.writeUInt32LE(filetype, 12);
  header.writeUInt32LE((dylinker ? 1 : 0) + dylibs.length, 16);
  header.writeUInt32LE(body.length, 20);
  return Buffer.concat([header, body]);
}

type Seatbelt = typeof import("../acp-seatbelt-execution.js");

export interface SyntheticSeatbeltHost {
  /** The unmodified Seatbelt module, reading system files through the stand-ins. */
  readonly seatbelt: Seatbelt;
  /** Run with the host's own files visible again (to check the real macOS files). */
  real<T>(run: () => T): T;
  restore(): void;
}

const QUERY = "?synthetic-system-files";
const FS_IMPORT = 'from "node:fs";';
let registered = false;

/**
 * Loads a separate instance of acp-seatbelt-execution.ts whose only difference
 * is where its `node:fs` import points, then presents /bin/cat and the Seatbelt
 * launcher to it as canonical, root-owned 0755 files holding a synthetic arm64
 * Mach-O header. Other importers of the module, and every other path, are
 * untouched.
 */
export async function loadSeatbeltOnSyntheticHost(): Promise<SyntheticSeatbeltHost> {
  const module = join(import.meta.dir, "..", "acp-seatbelt-execution.ts");
  if (!registered) {
    registered = true;
    plugin({
      name: "acp-synthetic-system-files",
      setup(build) {
        build.onLoad(
          { filter: /acp-seatbelt-execution\.ts\?synthetic-system-files$/ },
          async () => {
            const source = await Bun.file(module).text();
            if (source.split(FS_IMPORT).length !== 2)
              throw new Error("acp-seatbelt-execution.ts no longer has exactly one node:fs import");
            const view = JSON.stringify(join(import.meta.dir, "acp-system-files-fs.ts"));
            return { contents: source.replace(FS_IMPORT, `from ${view};`), loader: "ts" };
          },
        );
      },
    });
  }
  const seatbelt = (await import(module + QUERY)) as Seatbelt;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-system-files-")));
  ["/bin/cat", seatbelt.SANDBOX_EXEC].forEach((path, index) => {
    const copy = join(root, String(index));
    writeFileSync(copy, machO());
    chmodSync(copy, 0o755);
    present(path, copy);
  });
  setVisible(true);
  return {
    seatbelt,
    real(run) {
      const before = setVisible(false);
      let result: unknown;
      try {
        result = run();
      } catch (error) {
        setVisible(before);
        throw error;
      }
      if (result instanceof Promise) return result.finally(() => setVisible(before)) as never;
      setVisible(before);
      return result as never;
    },
    restore() {
      setVisible(false);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
