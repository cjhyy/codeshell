import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  claimBusinessCommit,
  type BusinessMethods,
} from "../../host/composition/business-calls.js";
import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import type { SessionAttachmentSaveOperations } from "../../shared/session-attachment-save.js";
import type { SessionAttachmentReply } from "../../shared/session-transport.js";
import { HostRevokedError } from "./authority.js";
import { InvalidParams, type DesktopHostServer } from "./server.js";

type Host = Pick<DesktopHostServer, "withWorkbenchAttachment">;
type Ticket = { caller: DesktopHostIdentity; port: object; address: unknown; expires: number };

const TICKET_MS = 10 * 60_000;
const MAX_TICKETS = 16;
const PER_DOCUMENT = 2;
const NAME_BYTES = 255;
const UNSAFE = new Set(['"', "*", "/", ":", "<", ">", "?", "\\", "|"]);
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

function unsafe(code: number) {
  return (
    code < 0x20 ||
    (code >= 0x7f && code < 0xa0) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0x200e ||
    code === 0x200f ||
    code === 0x061c
  );
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function fit(text: string, limit: number) {
  let out = "";
  for (const char of text) {
    if (bytes(out + char) > limit) break;
    out += char;
  }
  return out;
}

/**
 * A plain file name for the native dialog: Host-verified display name with
 * separators, controls and direction overrides neutralised. The extension is
 * kept as stored, never replaced or appended.
 */
export function safeAttachmentFilename(name: string): string {
  let out = "";
  for (const char of name.normalize("NFC"))
    out += unsafe(char.codePointAt(0)!) || UNSAFE.has(char) ? "_" : char;
  out = out
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (RESERVED.test(out)) out = "_" + out;
  if (bytes(out) > NAME_BYTES) {
    const dot = out.lastIndexOf(".");
    const ext = dot > 0 && bytes(out.slice(dot)) <= 32 ? out.slice(dot) : "";
    out = fit(ext ? out.slice(0, dot) : out, NAME_BYTES - bytes(ext)) + ext;
  }
  return out || "attachment";
}

const sameCaller = (a: DesktopHostIdentity, b: DesktopHostIdentity) =>
  a.webContentsId === b.webContentsId &&
  a.frameToken === b.frameToken &&
  a.frameGeneration === b.frameGeneration;

function refused(error: unknown): { status: "denied" } {
  if (error instanceof HostRevokedError || error instanceof InvalidParams)
    return { status: "denied" };
  throw error;
}

/**
 * Saving a registered original is two private Main calls around the native
 * dialog. Prepare checks the caller's own v3 read and returns only a safe
 * name and a ticket. Write consumes the ticket on the same port, reads and
 * rechecks again, and writes the verified bytes to the Main-picked path.
 * Tickets carry no bytes, belong to one document and expire.
 */
export function desktopAttachmentSaves(
  host: () => Host | undefined,
  now: () => number = Date.now,
): Pick<BusinessMethods, keyof SessionAttachmentSaveOperations> {
  const tickets = new Map<string, Ticket>();
  const prune = () => {
    const time = now();
    for (const [id, ticket] of tickets) if (ticket.expires <= time) tickets.delete(id);
  };
  const owned = (id: unknown, caller: DesktopHostIdentity) => {
    prune();
    const ticket = typeof id === "string" ? tickets.get(id) : undefined;
    if (!ticket || !sameCaller(ticket.caller, caller)) return;
    tickets.delete(id as string);
    return ticket;
  };
  return {
    async "sessionAttachments/prepare"({ caller, address }, grant) {
      const server = host();
      if (!server) return { status: "denied" };
      prune();
      const mine = [...tickets.values()].filter((ticket) => sameCaller(ticket.caller, caller));
      if (tickets.size >= MAX_TICKETS || mine.length >= PER_DOCUMENT)
        return { status: "unavailable" };
      try {
        return await server.withWorkbenchAttachment(
          caller,
          address,
          grant.signal,
          (value, assertCurrent, port) => {
            const reply = value as SessionAttachmentReply;
            if (reply.status !== "ok") return { status: reply.status };
            assertCurrent();
            grant.assertCurrent();
            const ticket = randomUUID();
            tickets.set(ticket, { caller, port, address, expires: now() + TICKET_MS });
            return { status: "ok" as const, ticket, name: safeAttachmentFilename(reply.name) };
          },
        );
      } catch (error) {
        return refused(error);
      }
    },
    async "sessionAttachments/write"({ caller, ticket: id, filePath }, grant) {
      const ticket = owned(id, caller);
      const server = host();
      if (!ticket || !server) return { status: "denied" };
      if (typeof filePath !== "string" || !isAbsolute(filePath)) throw new InvalidParams();
      try {
        return await server.withWorkbenchAttachment(
          caller,
          ticket.address,
          grant.signal,
          async (value, assertCurrent) => {
            const reply = value as SessionAttachmentReply;
            if (reply.status !== "ok") return { status: reply.status };
            assertCurrent();
            grant.assertCurrent();
            claimBusinessCommit(grant.permit);
            await writeFile(filePath, reply.bytes);
            return { status: "saved" as const };
          },
          ticket.port,
        );
      } catch (error) {
        return refused(error);
      }
    },
    "sessionAttachments/release"({ caller, ticket }) {
      owned(ticket, caller);
    },
  };
}
