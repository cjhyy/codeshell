/**
 * A marketplace backed by real local git repositories. Tests add, refresh and
 * install through the same functions the hosts call.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { addMarketplace, refreshMarketplace } from "../src/plugins/marketplaceManager.js";

export class FixtureRepo {
  readonly url: string;

  constructor(readonly dir: string) {
    this.url = pathToFileURL(dir).href;
  }

  write(path: string, content: string | object, mode?: number): this {
    const file = this.replace(path);
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    if (mode !== undefined) chmodSync(file, mode);
    return this;
  }

  link(path: string, target: string): this {
    symlinkSync(target, this.replace(path));
    return this;
  }

  commit(): void {
    if (!existsSync(join(this.dir, ".git"))) this.git("init", "-q", "--template=");
    this.git("add", "-A");
    const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost"];
    this.git(...author, "commit", "-q", "--allow-empty", "-m", "fixture");
  }

  private git(...args: string[]): void {
    execFileSync("git", ["-C", this.dir, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      stdio: ["ignore", "ignore", "pipe"],
    });
  }

  private replace(path: string): string {
    const file = join(this.dir, path);
    rmSync(file, { recursive: true, force: true });
    mkdirSync(dirname(file), { recursive: true });
    return file;
  }
}

export class FixtureMarketplace extends FixtureRepo {
  constructor(
    dir: string,
    readonly name = "shop",
  ) {
    super(dir);
  }

  /** Commit the listed plugins, then add the marketplace, or refresh it when already added. */
  async publish(plugins: Record<string, unknown>): Promise<void> {
    this.write(".claude-plugin/marketplace.json", {
      name: this.name,
      owner: { name: this.name },
      plugins: Object.entries(plugins).map(([name, source]) => ({ name, source })),
    }).commit();
    if ((await refreshMarketplace(this.name)).ok) return;
    const added = await addMarketplace(this.name, { source: "git", url: this.url });
    if (!added.ok) throw new Error(added.error);
  }
}
