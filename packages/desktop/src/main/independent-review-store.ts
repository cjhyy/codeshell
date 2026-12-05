import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import type { IndependentReviewRecord } from "../shared/review.js";
import { isDesktopSessionId } from "../shared/disk-session-query.js";

const reportFile = /^independent-review-([a-f0-9-]{36})\.json$/;
const maxBytes = 800_000;

async function sessionFolder(id: string): Promise<string | undefined> {
  if (!isDesktopSessionId(id)) return undefined;
  const directory = join(sessionsRoot(), id);
  const entry = await lstat(directory).catch(() => undefined);
  return entry?.isDirectory() && !entry.isSymbolicLink() ? directory : undefined;
}

export async function storeIndependentReview(
  sessionId: string,
  report: IndependentReviewRecord,
  assertCurrent: () => void,
): Promise<void> {
  const path = await sessionFolder(sessionId);
  const data = JSON.stringify(report);
  if (!path || Buffer.byteLength(data) > maxBytes) return;
  assertCurrent();
  const name = join(path, "independent-review-" + report.id + ".json");
  const temp = name + "." + randomUUID() + ".tmp";
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    assertCurrent();
    await rename(temp, name);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function readIndependentReviewHistory(sessionId: string) {
  const path = await sessionFolder(sessionId);
  if (!path) return [];
  const files = await readdir(path, { withFileTypes: true });
  const reports: IndependentReviewRecord[] = [];
  for (const file of files) {
    if (!file.isFile() || !reportFile.test(file.name)) continue;
    const handle = await open(
      join(path, file.name),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    ).catch(() => undefined);
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) continue;
      const data = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(data);
      if (bytesRead !== stat.size) continue;
      const report = JSON.parse(
        data.subarray(0, bytesRead).toString("utf8"),
      ) as IndependentReviewRecord;
      if (
        report.id === reportFile.exec(file.name)?.[1] &&
        Array.isArray(report.findings) &&
        typeof report.createdAt === "number" &&
        /^[a-f0-9]{64}$/.test(report.fingerprint)
      ) {
        reports.push(report);
      }
    } catch {
      // A partial or obsolete report cannot authorize preparing a repair.
    } finally {
      await handle.close();
    }
  }
  return reports
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
    .slice(0, 20);
}
