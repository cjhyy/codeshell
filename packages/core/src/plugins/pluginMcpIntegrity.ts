import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { readBoundedDescriptor } from "../utils/bounded-file.js";
import { pluginContentState, type InstallRecordOptions } from "./pluginTreeDigest.js";
import type { PluginInstallEntry } from "./types.js";

const DIGEST_DOMAIN = "codeshell-plugin-mcp-v1";
const ABSENT_MCP = "<absent>";
const UNSAFE_MCP = "<unsafe>";
const MAX_PLUGIN_MCP_CONFIG_BYTES = 1024 * 1024;

function readDeclaration(installPath: string, fileName: string): Buffer | null {
  try {
    const root = realpathSync(installPath);
    const candidate = join(installPath, fileName);
    const linkInfo = lstatSync(candidate);
    if (
      linkInfo.isSymbolicLink() ||
      !linkInfo.isFile() ||
      linkInfo.size > MAX_PLUGIN_MCP_CONFIG_BYTES
    ) {
      return null;
    }
    const target = realpathSync(candidate);
    const rel = relative(root, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    // Size the opened file and read at most the limit plus one byte, so a file
    // that grows after the check is refused instead of read to EOF.
    const fd = openSync(
      target,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_PLUGIN_MCP_CONFIG_BYTES) return null;
      const bytes = readBoundedDescriptor(fd, MAX_PLUGIN_MCP_CONFIG_BYTES, info.size + 1);
      if (!bytes) return null;
      return bytes;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function digest(bytes: Buffer | string): string {
  return createHash("sha256").update(DIGEST_DOMAIN).update("\0").update(bytes).digest("hex");
}

/** Hash and parse one bounded read so the approved bytes are the ones we use. */
export function pluginMcpDeclaration(installPath: string) {
  for (const name of ["mcp-servers.json", ".mcp.json"]) {
    try {
      lstatSync(join(installPath, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { digest: digest(`${UNSAFE_MCP}:${name}`) };
    }
    const bytes = readDeclaration(installPath, name);
    if (!bytes) return { digest: digest(`${UNSAFE_MCP}:${name}`) };
    const hash = digest(Buffer.concat([Buffer.from(`${name}\0`), bytes]));
    try {
      const parsed: unknown = JSON.parse(bytes.toString("utf-8"));
      return { digest: hash, parsed, keyed: name === "mcp-servers.json" };
    } catch {
      return { digest: hash };
    }
  }
  return { digest: digest(ABSENT_MCP) };
}

export function pluginMcpDigest(installPath: string): string {
  return pluginMcpDeclaration(installPath).digest;
}

export type PluginMcpApprovalState = "approved" | "pending" | "none";

/**
 * Compute trust for one install. The caller supplies whether the declaration
 * currently normalizes to at least one runnable MCP server, keeping the trust
 * layer coupled to the runtime's strict schema rather than a second parser.
 *
 * Install records still govern whole-plugin trust. The current MCP declaration
 * additionally has to match the one the user approved, including local edits.
 */
export function pluginMcpApprovalState(
  entry: PluginInstallEntry,
  hasMcpServers: boolean,
  currentDigest = pluginMcpDigest(entry.installPath),
): PluginMcpApprovalState {
  if (!hasMcpServers) return "none";
  if (!entry.mcpDigest || !entry.contentDigest) return "pending";
  return pluginContentState(entry) === "approved" && entry.approvedMcpDigest === currentDigest
    ? "approved"
    : "pending";
}

/**
 * Fields written at install/update. Installs with runnable MCP servers start
 * pending; only a byte-identical declaration retains consent, even on a local update.
 */
export function pluginMcpInstallRecord(
  installPath: string,
  hasMcpServers: boolean,
  previousEntries: PluginInstallEntry[] = [],
  _options: InstallRecordOptions = {},
): Pick<PluginInstallEntry, "mcpDigest" | "approvedMcpDigest"> {
  const mcpDigest = pluginMcpDigest(installPath);
  const previouslyApproved = previousEntries.some(
    (entry) => entry.mcpDigest !== undefined && entry.approvedMcpDigest === mcpDigest,
  );
  return {
    mcpDigest,
    ...(!hasMcpServers || previouslyApproved ? { approvedMcpDigest: mcpDigest } : {}),
  };
}
