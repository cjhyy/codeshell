import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mobileInputAttachmentBatch } from "@cjhyy/code-shell-core/session-v2";
import type { MobileWorkUploadOwner } from "./mobile-upload-service.js";
import type { MobileAttachmentSummary } from "./types.js";
import { validMobileUpload } from "./mobile-limits.js";

interface StoredUpload extends MobileAttachmentSummary {
  uploadId: string;
  deviceId: string;
  owner: MobileWorkUploadOwner;
  sha256: string;
  expiresAt: number;
  claimAttempts: number;
}

// The payload already carries the server-generated upload ID. It is the only
// file key a phone needs. Never interpret a client-supplied path as storage.
function directory(owner: MobileWorkUploadOwner) {
  const scope = JSON.stringify([owner.hostId, owner.sessionId]);
  return "queued-" + createHash("sha256").update(scope).digest("hex");
}

/** Move by rename on the same volume. Only the small ownership record is serialized. */
export function saveQueuedUpload(root: string, source: string, record: StoredUpload): string {
  const dir = join(root, directory(record.owner));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("Invalid queue directory");
  const path = join(dir, record.uploadId + ".upload");
  const tmp = path + ".tmp";
  const { deviceId, owner, sha256, clientId, name, mime, size, expiresAt, claimAttempts } = record;
  const json = JSON.stringify({
    deviceId,
    owner,
    sha256,
    clientId,
    name,
    mime,
    size,
    expiresAt,
    claimAttempts,
  });
  try {
    writeFileSync(tmp, json, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path + ".json");
    if (path !== source) renameSync(source, path);
    return path;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Restore only completed work uploads. Ordinary and resumable tickets stay transient. */
export function* queuedUploads(root: string) {
  const list = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  for (const folder of list(root)) {
    if (!folder.isDirectory() || !/^queued-[a-f0-9]{64}$/.test(folder.name)) continue;
    const dir = join(root, folder.name);
    for (const file of list(dir)) {
      const match = /^([A-Za-z0-9_-]{32})\.upload\.json$/.exec(file.name);
      if (!match || !file.isFile()) continue;
      const uploadId = match[1]!;
      const finalPath = join(dir, uploadId + ".upload");
      try {
        const path = join(dir, file.name);
        if (lstatSync(path).size > 64 * 1024) continue;
        const stored = JSON.parse(readFileSync(path, "utf8")) as StoredUpload;
        const { deviceId, owner, sha256, clientId, name, mime, size, expiresAt, claimAttempts } =
          stored;
        const { viewerId, ...scope } = owner;
        const metadata = { clientId, name, mime, size };
        const info = lstatSync(finalPath);
        if (
          !info.isFile() ||
          info.size !== size ||
          directory(owner) !== folder.name ||
          !mobileInputAttachmentBatch.params.safeParse({ ...scope, uploads: [metadata] }).success ||
          !validMobileUpload(mime, size, true) ||
          !deviceId?.trim() ||
          !viewerId?.trim() ||
          !/^[a-f0-9]{64}$/.test(sha256) ||
          !Number.isFinite(expiresAt) ||
          !Number.isSafeInteger(claimAttempts) ||
          claimAttempts < 0
        )
          continue;
        yield {
          ...metadata,
          uploadId,
          deviceId,
          owner,
          sha256,
          expiresAt,
          claimAttempts,
          finalPath,
          partPath: join(dir, uploadId + ".part"),
        };
      } catch {
        // An incomplete record must not revive a ticket or hide the other inputs.
      }
    }
  }
}
