import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Account = { relayOrigin: string; accountId?: string };

/**
 * Remembers, outside the computer registration, which account its owner allowed
 * to reach this computer. A lost registration is replaced by one with remote
 * access off; this is only used to say so. It never grants access.
 */
export class RemoteAccessChoice {
  private readonly path: string;
  private saved?: { origin: string; accountId: string } | null;

  constructor(directory: string) {
    this.path = join(directory, "remote-access-choice.json");
  }

  private read() {
    if (this.saved !== undefined) return this.saved;
    this.saved = null;
    try {
      const value = JSON.parse(readFileSync(this.path, "utf8"));
      if (typeof value?.origin === "string" && typeof value.accountId === "string")
        this.saved = { origin: value.origin, accountId: value.accountId };
    } catch {
      // Missing or unreadable: there is nothing to remind the owner about.
    }
    return this.saved;
  }

  allowed(account: Account): boolean {
    const saved = this.read();
    return !!saved && saved.origin === account.relayOrigin && saved.accountId === account.accountId;
  }

  /** Throws when the file cannot be changed; the choice still holds for this run. */
  set(account: Account, allowed: boolean): void {
    if (this.allowed(account) === allowed) return;
    if (!allowed || !account.accountId) {
      this.saved = null;
      rmSync(this.path, { force: true });
      return;
    }
    this.saved = { origin: account.relayOrigin, accountId: account.accountId };
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(this.saved), { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
