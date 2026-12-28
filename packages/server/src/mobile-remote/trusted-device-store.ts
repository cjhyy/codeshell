import { open } from "node:fs/promises";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { acquireFileLock } from "@cjhyy/code-shell-core/internal";
import type { TrustedDevice, TrustedDevicePublic } from "./types.js";

const MAX_DEVICE_ID_LENGTH = 512;
const MAX_DEVICE_NAME_LENGTH = 512;
const MAX_DEVICE_SECRET_LENGTH = 4_096;
const MAX_TRUSTED_DEVICE_ROWS = 4_096;
const MAX_TRUSTED_DEVICE_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Constant-time compare for a device's bearer credential (secretHash), so
 * authentication doesn't leak hash bytes through compare-timing (Y-3).
 * `timingSafeEqual` requires equal-length buffers and throws otherwise — a
 * length mismatch is itself a non-match, so we short-circuit to false. The
 * length check isn't constant-time, but it only reveals the (fixed, public)
 * length of a correct hash, not its content.
 */
function secretHashEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class TrustedDeviceStore {
  /** Account handoffs never create durable pairing credentials, even after a crash. */
  private readonly ephemeral = new Map<string, { device: TrustedDevice; expiresAt: number }>();
  /** Account identities ended on purpose. Unlike an expired one, none is ever issued again. */
  private readonly endedEphemeral = new Set<string>();
  /** The authorization behind each account identity of this run, also after its grant ran out. */
  private readonly authorizations = new Map<string, { id: string; device: TrustedDevice }>();
  /**
   * Refused by this run while the files do not say so yet: paired devices by id, account phones
   * by authorization. They stay listed as revoked, so that saving can be tried again.
   */
  private readonly unsavedRows = new Map<string, { revokedAt: number; remove: boolean }>();
  private readonly unsavedAuthorizations = new Map<string, TrustedDevice>();
  private readonly removedAuthorizationsPath: string;

  private pushSnapshot?: {
    version: string;
    recipients: ReadonlyMap<string, NonNullable<TrustedDevice["pushSubscription"]>>;
  };
  constructor(private readonly filePath: string) {
    this.removedAuthorizationsPath = join(
      dirname(filePath),
      `${basename(filePath, ".json")}.removed-authorizations.json`,
    );
  }

  addEphemeralDevice(input: {
    id: string;
    name: string;
    secretHash: string;
    expiresAt: number;
    /** The account authorization behind it, which revoking or removing the device refuses. */
    authorizationId?: string;
  }): TrustedDevicePublic {
    const name = normalizeDeviceName(input.name);
    if (
      !name ||
      !isBoundedOpaqueString(input.id, MAX_DEVICE_ID_LENGTH) ||
      this.endedEphemeral.has(input.id) ||
      !isBoundedOpaqueString(input.secretHash, MAX_DEVICE_SECRET_LENGTH) ||
      !isTimestamp(input.expiresAt) ||
      input.expiresAt <= Date.now() ||
      input.expiresAt > Date.now() + 10 * 60_000
    )
      throw new Error("Invalid short-lived device grant");
    this.pruneEphemeral();
    if (this.ephemeral.has(input.id)) throw new Error("Short-lived device is already in use");
    if (this.ephemeral.size >= 128) throw new Error("Short-lived device limit reached");
    const device: TrustedDevice = {
      id: input.id,
      name,
      secretHash: input.secretHash,
      createdAt: Date.now(),
    };
    this.ephemeral.set(device.id, { device, expiresAt: input.expiresAt });
    if (input.authorizationId)
      this.authorizations.set(device.id, { id: input.authorizationId, device });
    return this.toPublic(device);
  }

  private pruneEphemeral(): void {
    const now = Date.now();
    for (const [id, grant] of this.ephemeral) if (grant.expiresAt <= now) this.ephemeral.delete(id);
  }

  /** A newly redeemed entrance grant may renew only its existing live identity. */
  renewEphemeralDevice(id: string, secretHash: string, expiresAt: number): boolean {
    this.pruneEphemeral();
    const grant = this.ephemeral.get(id);
    const now = Date.now();
    if (
      !grant ||
      !isBoundedOpaqueString(secretHash, MAX_DEVICE_SECRET_LENGTH) ||
      !secretHashEquals(grant.device.secretHash, secretHash) ||
      !isTimestamp(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 10 * 60_000
    )
      return false;
    grant.expiresAt = Math.max(grant.expiresAt, expiresAt);
    return true;
  }

  /** Account identities require their matching entrance grant on every transport. */
  isEphemeralDevice(id: string): boolean {
    this.pruneEphemeral();
    return this.ephemeral.has(id);
  }

  /** Retiring an account grant must never acquire or mutate the durable pairing store. */
  removeEphemeralDevice(id: string): boolean {
    return this.ephemeral.delete(id);
  }

  /** A sign-out or revocation, as opposed to a grant that merely ran out. */
  endEphemeralDevice(id: string): boolean {
    this.endedEphemeral.add(id);
    return this.ephemeral.delete(id);
  }

  hasEndedEphemeralDevice(id: string): boolean {
    return this.endedEphemeral.has(id);
  }

  /**
   * Whether the phone with this account authorization was deleted here. The relay does not
   * know and keeps vouching for it. Throws when the list cannot be read.
   */
  isAuthorizationRemoved(authorizationId: string): boolean {
    return (
      this.unsavedAuthorizations.has(authorizationId) ||
      this.readRemovedAuthorizations().includes(authorizationId)
    );
  }

  addDevice(input: { name: string; secretHash: string }): TrustedDevicePublic {
    const name = normalizeDeviceName(input.name);
    if (!name) throw new Error("Invalid trusted device name");
    if (!isBoundedOpaqueString(input.secretHash, MAX_DEVICE_SECRET_LENGTH)) {
      throw new Error("Invalid trusted device secret");
    }
    this.pruneEphemeral();
    if (
      [...this.ephemeral.values()].some(({ device }) =>
        secretHashEquals(device.secretHash, input.secretHash),
      )
    )
      throw new Error("Account device credentials cannot be paired permanently");
    return this.mutate((devices) => {
      // Get-or-create by secretHash. A phone's secret is stable per browser
      // (persisted in localStorage as cs.deviceSecret), so re-scanning the QR
      // code must reuse its live row rather than accumulating duplicates.
      const existing = devices.find((d) => secretHashEquals(d.secretHash, input.secretHash));
      if (existing) {
        if (existing.revokedAt) {
          throw new Error("Trusted device was revoked; remove it before pairing again");
        }
        existing.name = name;
        existing.lastSeenAt = Date.now();
        return { result: this.toPublic(existing), changed: true };
      }
      if (devices.length >= MAX_TRUSTED_DEVICE_ROWS) {
        throw new Error("Trusted device limit reached");
      }
      const device: TrustedDevice = {
        id: randomUUID(),
        name,
        secretHash: input.secretHash,
        createdAt: Date.now(),
      };
      devices.push(device);
      return { result: this.toPublic(device), changed: true };
    });
  }

  pushEnabled(id: string): boolean {
    return this.readRows().some((d) => d.id === id && !d.revokedAt && d.pushOptedIn === true);
  }

  /** The device's current notification address id, if it has one. */
  pushHandle(id: string): string | undefined {
    const device = this.readRows().find((d) => d.id === id && !d.revokedAt);
    return typeof device?.pushSubscription?.handle === "string"
      ? device.pushSubscription.handle
      : undefined;
  }

  async pushRecipients(): Promise<
    ReadonlyMap<string, NonNullable<TrustedDevice["pushSubscription"]>>
  > {
    // Pairing updates atomically replace the file, including updates by another Host process.
    const fd = await open(
      this.filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    ).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!fd) return new Map();
    try {
      const stat = await fd.stat({ bigint: true });
      if (!stat.isFile() || stat.size > BigInt(MAX_TRUSTED_DEVICE_FILE_BYTES))
        throw new Error("Trusted device store is corrupt");
      const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
      if (this.pushSnapshot?.version === version)
        return this.withoutRefused(this.pushSnapshot.recipients);
      const recipients = new Map<string, NonNullable<TrustedDevice["pushSubscription"]>>();
      for (const device of parseDevices(await fd.readFile("utf8"))) {
        const sub = device.pushSubscription;
        if (
          !device.revokedAt &&
          device.pushOptedIn === true &&
          sub &&
          typeof sub.handle === "string" &&
          /^[\w-]{1,8192}$/.test(sub.handle) &&
          isTimestamp(sub.expiresAt)
        )
          recipients.set(device.id, sub);
      }
      this.pushSnapshot = { version, recipients };
      return this.withoutRefused(recipients);
    } finally {
      await fd.close();
    }
  }

  private withoutRefused<T>(recipients: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
    if (!this.unsavedRows.size) return recipients;
    return new Map([...recipients].filter(([id]) => !this.unsavedRows.has(id)));
  }

  beginPushChange(id: string, disable: boolean, refresh = false): string | undefined {
    return this.mutate((devices) => {
      const device = devices.find((row) => row.id === id && !row.revokedAt);
      if (!device) return { result: undefined, changed: false };
      if (refresh && !device.pushOptedIn) return { result: undefined, changed: false };
      const revision = randomUUID();
      device.pushRevision = revision;
      if (disable) {
        delete device.pushSubscription;
        delete device.pushOptedIn;
      }
      return { result: revision, changed: true };
    });
  }

  commitPushChange(
    id: string,
    revision: string,
    sub: NonNullable<TrustedDevice["pushSubscription"]>,
  ): boolean {
    return this.mutate((devices) => {
      const device = devices.find(
        (row) => row.id === id && !row.revokedAt && row.pushRevision === revision,
      );
      if (!device) return { result: false, changed: false };
      device.pushSubscription = sub;
      device.pushOptedIn = true;
      return { result: true, changed: true };
    });
  }

  expirePush(id: string, handle: string): void {
    this.mutate((devices) => {
      const device = devices.find(
        (row) => row.id === id && row.pushSubscription?.handle === handle,
      );
      if (device) delete device.pushSubscription;
      return { result: undefined, changed: !!device };
    });
  }

  /** Management display only. Never add offline approvals to the live trust list. */
  listWithGatewayPermissions(directory: string): TrustedDevicePublic[] {
    const list = this.listDevices();
    const raw = this.readFile(join(directory, "gateway-access.json"));
    if (!raw) return list;
    const state = JSON.parse(raw);
    for (const row of state.access) {
      if (
        !/^gw\.[A-Za-z0-9_-]{43}$/.test(row.localId) ||
        !isTimestamp(row.expiresAt) ||
        row.expiresAt <= Date.now() ||
        typeof row.authorizationId !== "string" ||
        this.isAuthorizationRemoved(row.authorizationId)
      )
        continue;
      const active = list.find((d) => d.id === row.localId);
      const name = normalizeDeviceName(row.name ?? "") || "Account device";
      if (active) {
        active.name = name;
        continue;
      }
      const device = {
        id: row.localId,
        name,
        createdAt: row.expiresAt - 90 * 86400000,
        secretHash: "",
      };
      this.authorizations.set(row.localId, { id: row.authorizationId, device });
      list.push(this.toPublic(device));
    }
    return list;
  }

  listDevices(): TrustedDevicePublic[] {
    this.pruneEphemeral();
    return [
      ...this.readRows(),
      ...[...this.ephemeral.values()].map((grant) => grant.device),
      ...this.unsavedAuthorizations.values(),
    ].map((device) => this.toPublic(device));
  }

  authenticate(id: string, secretHash: string): TrustedDevicePublic | undefined {
    if (
      !isBoundedOpaqueString(id, MAX_DEVICE_ID_LENGTH) ||
      !isBoundedOpaqueString(secretHash, MAX_DEVICE_SECRET_LENGTH)
    ) {
      return undefined;
    }
    this.pruneEphemeral();
    const temporary = this.ephemeral.get(id)?.device;
    if (temporary) {
      if (temporary.revokedAt || !secretHashEquals(temporary.secretHash, secretHash)) return;
      temporary.lastSeenAt = Date.now();
      return this.toPublic(temporary);
    }
    const matches = (item: TrustedDevice) =>
      item.id === id && !item.revokedAt && secretHashEquals(item.secretHash, secretHash);
    const known = this.readRows().find(matches);
    if (!known) return undefined;
    const lastSeenAt = Date.now();
    try {
      return this.mutate((devices) => {
        const device = devices.find(matches);
        if (!device) return { result: undefined, changed: false };
        device.lastSeenAt = lastSeenAt;
        return { result: this.toPublic(device), changed: true };
      });
    } catch {
      // The device is trusted whether or not the time of this visit can be saved.
      return this.toPublic({ ...known, lastSeenAt });
    }
  }

  /**
   * Refuse a device from now on without touching the disk: `revoke` and `remove` do this first
   * and then save it. An account phone is refused by its authorization; verifying again gives
   * it a new one.
   */
  refuse(id: string, remove = false): void {
    if (!isBoundedOpaqueString(id, MAX_DEVICE_ID_LENGTH)) return;
    const revokedAt = Date.now();
    const authorization = this.authorizations.get(id);
    if (authorization) {
      if (!this.unsavedAuthorizations.has(authorization.id))
        this.unsavedAuthorizations.set(authorization.id, { ...authorization.device, revokedAt });
      for (const [device, { id: other }] of this.authorizations)
        if (other === authorization.id) this.endEphemeralDevice(device);
    } else if (this.ephemeral.has(id)) {
      this.endEphemeralDevice(id);
    } else {
      const refused = this.unsavedRows.get(id);
      this.unsavedRows.set(id, { revokedAt, ...refused, remove: remove || !!refused?.remove });
    }
  }

  /** Throws when it cannot be saved. The device stays refused for the rest of this run. */
  revoke(id: string): boolean {
    return this.end(id, false);
  }

  /** Hard-delete a device row entirely (no revoked zombie left behind). Throws like `revoke`. */
  remove(id: string): boolean {
    return this.end(id, true);
  }

  private end(id: string, remove: boolean): boolean {
    if (!isBoundedOpaqueString(id, MAX_DEVICE_ID_LENGTH)) return false;
    const account = this.ephemeral.has(id) || this.authorizations.has(id);
    this.refuse(id, remove);
    if (!account) return this.mutate((_, ended) => ({ result: ended.has(id), changed: false }));
    this.saveRemovedAuthorizations();
    return true;
  }

  /** Rename a device's display label. Rejects blank names and unknown ids. */
  rename(id: string, name: string): boolean {
    if (!isBoundedOpaqueString(id, MAX_DEVICE_ID_LENGTH)) return false;
    const trimmed = normalizeDeviceName(name);
    if (!trimmed) return false;
    return this.mutate((devices) => {
      const device = devices.find((item) => item.id === id);
      if (!device) return { result: false, changed: false };
      device.name = trimmed;
      return { result: true, changed: true };
    });
  }

  /**
   * Serialize read-modify-write across desktop/server processes. Every save also writes what
   * this run refused before and could not save; `ended` names the rows that changed.
   */
  private mutate<R>(
    mutation: (
      devices: TrustedDevice[],
      ended: ReadonlySet<string>,
    ) => { result: R; changed: boolean },
  ): R {
    this.ensurePrivateParent();
    const release = acquireFileLock(this.filePath);
    try {
      // Crucially reload INSIDE the lock; atomic rename alone cannot prevent
      // two writers that both read revision N from losing one update.
      const devices = this.readAll();
      const ended = this.endUnsavedRows(devices);
      const { result, changed } = mutation(devices, ended);
      if (changed || ended.size) this.writeFile(this.filePath, devices);
      this.unsavedRows.clear();
      return result;
    } finally {
      release();
    }
  }

  private endUnsavedRows(devices: TrustedDevice[]): Set<string> {
    const ended = new Set<string>();
    for (const [id, { revokedAt, remove }] of this.unsavedRows) {
      const index = devices.findIndex((item) => item.id === id);
      const device = devices[index];
      if (!device || (device.revokedAt && !remove)) continue;
      ended.add(id);
      if (remove) devices.splice(index, 1);
      else {
        delete device.pushSubscription;
        delete device.pushRevision;
        delete device.pushOptedIn;
        device.revokedAt = revokedAt;
      }
    }
    return ended;
  }

  private saveRemovedAuthorizations(): void {
    if (!this.unsavedAuthorizations.size) return;
    this.ensurePrivateParent();
    const release = acquireFileLock(this.filePath);
    try {
      const removed = [...this.readRemovedAuthorizations(), ...this.unsavedAuthorizations.keys()];
      this.writeFile(this.removedAuthorizationsPath, [...new Set(removed)]);
      this.unsavedAuthorizations.clear();
    } finally {
      release();
    }
  }

  private readRemovedAuthorizations(): string[] {
    const raw = this.readFile(this.removedAuthorizationsPath);
    return raw === undefined ? [] : parseRemovedAuthorizations(raw);
  }

  /** The stored rows as this run sees them: one that it refuses is revoked, saved or not. */
  private gatewayActive?: (grant: string) => boolean;
  setGatewayCheck(check?: (grant: string) => boolean) {
    this.gatewayActive = check;
  }
  linked(id: string): string | undefined {
    return this.readAll().find((row) => row.id === id)?.gatewayAuthorization;
  }
  link(id: string, grant: string) {
    if (
      !this.gatewayActive?.(grant) ||
      this.unsavedRows.has(id) ||
      this.isAuthorizationRemoved(grant)
    )
      throw Error("Access unavailable");
    this.mutate((rows) => {
      const row = rows.find((r) => r.id === id);
      if (!row || row.revokedAt || row.gatewayAuthorization || !this.gatewayActive?.(grant))
        throw Error("Pairing unavailable");
      row.gatewayAuthorization = grant;
      return { result: true, changed: true };
    });
  }
  private readRows(): TrustedDevice[] {
    const devices = this.readAll();
    for (const device of devices) {
      device.revokedAt ??= this.unsavedRows.get(device.id)?.revokedAt;
      const grant = device.gatewayAuthorization;
      if (grant && (!this.gatewayActive?.(grant) || this.isAuthorizationRemoved(grant)))
        device.revokedAt ??= Date.now();
    }
    return devices;
  }

  private readAll(): TrustedDevice[] {
    const raw = this.readFile(this.filePath);
    return raw === undefined ? [] : parseDevices(raw);
  }

  /** `undefined` when there is no file yet. */
  private readFile(path: string): string | undefined {
    let descriptor: number | undefined;
    try {
      const pathInfo = lstatSync(path);
      if (
        pathInfo.isSymbolicLink() ||
        !pathInfo.isFile() ||
        pathInfo.size > MAX_TRUSTED_DEVICE_FILE_BYTES
      ) {
        throw new Error("Trusted device store is corrupt");
      }
      descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = fstatSync(descriptor);
      if (!opened.isFile() || opened.size > MAX_TRUSTED_DEVICE_FILE_BYTES) {
        throw new Error("Trusted device store is corrupt");
      }
    } catch (error) {
      if (descriptor !== undefined) {
        closeSync(descriptor);
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (error instanceof Error && error.message === "Trusted device store is corrupt") {
        throw error;
      }
      throw new Error("Trusted device store is corrupt", { cause: error });
    }
    try {
      return readFileSync(descriptor, "utf8");
    } finally {
      closeSync(descriptor);
    }
  }

  private writeFile(path: string, value: unknown): void {
    this.ensurePrivateParent();
    const serialized = JSON.stringify(value, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > MAX_TRUSTED_DEVICE_FILE_BYTES) {
      throw new Error("Trusted device store is too large");
    }
    try {
      const target = lstatSync(path);
      if (target.isSymbolicLink() || !target.isFile()) {
        throw new Error("Trusted device store is corrupt");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // 0o600: devices.json holds each device's secretHash (its bearer credential).
    // Owner-only, same hardening as settings.json/credentials.json/cookie leases.
    const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, serialized, {
        encoding: "utf-8",
        flag: "wx",
        mode: 0o600,
      });
      renameSync(tempPath, path);
      try {
        chmodSync(path, 0o600);
      } catch {
        // Best effort: tighten an existing file on platforms that support it.
      }
    } finally {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Never hide the original write/rename error with cleanup failure.
      }
    }
  }

  private ensurePrivateParent(): string {
    const parent = dirname(this.filePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const metadata = lstatSync(parent);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error("Trusted device store parent must be a real directory");
    }
    try {
      chmodSync(parent, 0o700);
    } catch {
      // Best effort on platforms/filesystems without POSIX permissions.
    }
    return parent;
  }

  private toPublic(device: TrustedDevice): TrustedDevicePublic {
    return {
      id: device.id,
      name: device.name,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      revokedAt: device.revokedAt,
    };
  }
}

function parseDevices(raw: string): TrustedDevice[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("Trusted device store is corrupt", { cause: error });
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > MAX_TRUSTED_DEVICE_ROWS ||
    !parsed.every(isTrustedDevice)
  ) {
    throw new Error("Trusted device store is corrupt");
  }
  const ids = new Set<string>();
  for (const device of parsed) {
    if (ids.has(device.id)) throw new Error("Trusted device store is corrupt");
    ids.add(device.id);
  }
  return parsed;
}

function parseRemovedAuthorizations(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("Removed authorization list is corrupt", { cause: error });
  }
  if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string"))
    throw new Error("Removed authorization list is corrupt");
  return parsed;
}

function isTrustedDevice(value: unknown): value is TrustedDevice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const device = value as Record<string, unknown>;
  return (
    isBoundedOpaqueString(device.id, MAX_DEVICE_ID_LENGTH) &&
    !/^(?:gw\.|account:)/.test(device.id) &&
    typeof device.name === "string" &&
    device.name.length <= MAX_DEVICE_NAME_LENGTH &&
    !device.name.includes("\0") &&
    isBoundedOpaqueString(device.secretHash, MAX_DEVICE_SECRET_LENGTH) &&
    (device.gatewayAuthorization === undefined ||
      (typeof device.gatewayAuthorization === "string" &&
        /^[0-9a-f-]{36}$/.test(device.gatewayAuthorization))) &&
    isTimestamp(device.createdAt) &&
    (device.lastSeenAt === undefined || isTimestamp(device.lastSeenAt)) &&
    (device.revokedAt === undefined || isTimestamp(device.revokedAt))
  );
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedOpaqueString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !value.includes("\0")
  );
}

function normalizeDeviceName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.includes("\0")) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_DEVICE_NAME_LENGTH ? trimmed : undefined;
}
