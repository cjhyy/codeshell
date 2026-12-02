import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { app, BrowserWindow, session } from "electron";
import { chromium, type BrowserContext, type Cookie } from "playwright-core";
import { defaultBrowserRuntimeProfilesRoot, safeBrowserRuntimeProfileId } from "./profile.js";
import { defaultLaunchCandidates } from "./legacy-chromium.js";

type JobCookie = Cookie & { _crHasCrossSiteAncestor?: boolean };

const marker = "codeshell-automation-storage-v1";
const pending = new Map<string, Promise<string>>();
const originStores = [
  "Local Storage",
  "IndexedDB",
  "File System",
  "Service Worker",
  "WebStorage",
  "Session Storage",
  "Storage",
  "SharedStorage",
  "QuotaManager",
  "QuotaManager-journal",
];

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function copyOwned(source: string, destination: string) {
  if (!(await entry(source))) return;
  await cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (path) => {
      const stat = await lstat(path);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error("Unexpected file in job profile");
      return true;
    },
  });
}

// Obtain only the scheduled job's persistent cookies using the browser that
// previously owned them. The source profile is never opened or modified.
async function jobCookies(profile: string, scratchRoot: string): Promise<JobCookie[]> {
  const original = join(profile, "Default");
  const db = (await entry(join(original, "Network", "Cookies"))) ? "Network/Cookies" : "Cookies";
  const file = await entry(join(original, db));
  if (!file) return [];
  if (!file.isFile()) throw new Error("Unexpected automation cookie store");
  const { DatabaseSync } = await import("node:sqlite");
  const expectedDb = new DatabaseSync(join(original, db), { readOnly: true });
  let expected: number;
  try {
    expected = Number(
      expectedDb
        .prepare("SELECT count(*) AS n FROM cookies WHERE is_persistent=1 AND expires_utc > ?")
        .get((Date.now() + 11644473600000) * 1000)?.n,
    );
  } finally {
    expectedDb.close();
  }
  if (!expected) return [];

  for (const candidate of defaultLaunchCandidates()) {
    const scratch = await mkdtemp(join(scratchRoot, ".automation-cookie-"));
    let browser: BrowserContext | undefined;
    try {
      await mkdir(join(scratch, "Default", db === "Cookies" ? "" : "Network"), { recursive: true });
      await copyOwned(join(profile, "Local State"), join(scratch, "Local State"));
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        await copyOwned(join(original, db + suffix), join(scratch, "Default", db + suffix));
      browser = await chromium.launchPersistentContext(scratch, {
        headless: true,
        offline: true,
        serviceWorkers: "block",
        args: ["--disable-background-networking"],
        ...(candidate.channel
          ? { channel: candidate.channel }
          : { executablePath: candidate.executablePath }),
      });
      const cookies = (await browser.cookies()).filter(
        (cookie) => cookie.expires > Date.now() / 1000,
      );
      if (cookies.length === expected) return cookies;
    } catch {
      // Another browser supported by the previous release may own this job.
    } finally {
      await browser?.close();
      await rm(scratch, { recursive: true, force: true });
    }
  }
  throw new Error("Could not verify the previous automation login. Its profile has been retained.");
}

function cookieIdentity(cookie: {
  name: string;
  domain: string;
  path: string;
  partitionKey?: string;
}) {
  return JSON.stringify([cookie.name, cookie.domain, cookie.path, cookie.partitionKey]);
}

async function importCookies(partition: string, cookies: JobCookie[]) {
  if (!cookies.length) return;
  const target = session.fromPartition(partition);
  const win = new BrowserWindow({
    show: false,
    webPreferences: { session: target, sandbox: true, nodeIntegration: false },
  });
  try {
    const wire = win.webContents.debugger;
    wire.attach("1.3");
    // Network commands operate on this blank WebContents' dedicated partition.
    if (
      cookies.some(
        (cookie) => cookie.partitionKey && typeof cookie._crHasCrossSiteAncestor !== "boolean",
      )
    )
      throw new Error("Cannot verify the previous automation cookie partition");
    const params = cookies.map(
      ({ partitionKey, _crHasCrossSiteAncestor, domain, path, ...cookie }) => ({
        ...cookie,
        path,
        url: (cookie.secure ? "https://" : "http://") + domain.replace(/^\./, "") + path,
        ...(domain.startsWith(".") ? { domain } : {}),
        ...(partitionKey
          ? {
              partitionKey: {
                topLevelSite: partitionKey,
                hasCrossSiteAncestor: _crHasCrossSiteAncestor,
              },
            }
          : {}),
      }),
    );
    await wire.sendCommand("Network.setCookies", { cookies: params });
    const result = await wire.sendCommand("Network.getAllCookies");
    const verified = new Map<string, string>(
      result.cookies.map(
        (cookie: Omit<Cookie, "partitionKey"> & { partitionKey?: { topLevelSite: string } }) => {
          const site = cookie.partitionKey;
          return [cookieIdentity({ ...cookie, partitionKey: site?.topLevelSite }), cookie.value];
        },
      ),
    );
    if (cookies.some((cookie) => verified.get(cookieIdentity(cookie)) !== cookie.value))
      throw new Error("Incomplete automation authentication transfer");
    await target.cookies.flushStore();
  } finally {
    win.destroy();
  }
}

export function partitionForAutomation(jobId: string): string {
  return "persist:automation-browser-" + createHash("sha256").update(jobId).digest("hex");
}

async function prepareJobPartition(jobId: string): Promise<string> {
  const partition = partitionForAutomation(jobId);
  const name = "automation:" + jobId;
  const profilesRoot = defaultBrowserRuntimeProfilesRoot(app.getPath("home"));
  const source = join(profilesRoot, safeBrowserRuntimeProfileId(name));
  const parent = join(app.getPath("sessionData"), "Partitions");
  const migrated = partition + "-imported";
  const destination = join(parent, migrated.slice("persist:".length));
  const receipt = join(destination, marker);
  const state = (await entry(receipt)) ? await readFile(receipt, "utf8") : undefined;
  if (state === "complete") return migrated;
  if (!(await entry(source))) {
    if (state) throw new Error("Previous automation profile is required to finish migration");
    return partition;
  }
  if (
    name !== safeBrowserRuntimeProfileId(name) ||
    (await realpath(source)) !== join(await realpath(profilesRoot), name) ||
    !(await lstat(source)).isDirectory() ||
    (await entry(join(source, "SingletonLock")))
  )
    throw new Error("Previous automation profile is ambiguous or currently in use");
  const original = join(source, "Default");
  if (!(await entry(original))) {
    if (state) throw new Error("Previous automation data is missing during migration");
    return partition;
  }
  if (
    !(await lstat(original)).isDirectory() ||
    (await realpath(original)) !== join(await realpath(source), "Default")
  )
    throw new Error("Unexpected automation profile directory");
  const network = await entry(join(original, "Network"));
  if (network && !network.isDirectory()) throw new Error("Unexpected automation network directory");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const cookies = await jobCookies(source, parent);
  if (!state) {
    if (await entry(destination)) throw new Error("Automation migration destination is occupied");
    const staging = await mkdtemp(join(parent, ".automation-origin-"));
    try {
      for (const store of originStores)
        await copyOwned(join(original, store), join(staging, store));
      await writeFile(join(staging, marker), "pending", { mode: 0o600 });
      await rename(staging, destination);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } else if (state !== "pending") throw new Error("Unrecognised automation migration state");
  if (resolve(session.fromPartition(migrated).storagePath ?? "") !== resolve(destination))
    throw new Error("Automation partition storage path does not match its migration");
  await importCookies(migrated, cookies);
  if (await entry(join(source, "SingletonLock")))
    throw new Error("Previous automation profile reopened during migration");
  const next = receipt + "." + randomUUID();
  await writeFile(next, "complete", { mode: 0o600 });
  await rename(next, receipt);
  return migrated;
}

export function prepareAutomationPartition(jobId: string): Promise<string> {
  const existing = pending.get(jobId);
  if (existing) return existing;
  const work = prepareJobPartition(jobId).finally(() => pending.delete(jobId));
  pending.set(jobId, work);
  return work;
}
