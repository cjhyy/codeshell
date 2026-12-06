import { createHash } from "node:crypto";
import type { ToolDefinition } from "../types.js";

const frozenDigests = new WeakMap<readonly ToolDefinition[], string>();

export function toolSchemaDigest(definitions: readonly ToolDefinition[]): string {
  const cached = frozenDigests.get(definitions);
  if (cached) return cached;
  const digest = createHash("sha256").update(JSON.stringify(definitions)).digest("hex");
  if (Object.isFrozen(definitions)) frozenDigests.set(definitions, digest);
  return digest;
}

type Change = "initial" | "catalog" | "selection" | "schema" | "unchanged";

export class ToolSurfaceGenerations {
  private catalogDigest?: string;
  private wireDigest?: string;
  private activeMembership?: string;
  private catalogGeneration = 0;
  private activeSurfaceGeneration = 0;

  observe(
    catalog: readonly ToolDefinition[],
    wire: readonly ToolDefinition[],
    activeNames: readonly string[],
  ) {
    const catalogDigest = toolSchemaDigest(catalog);
    const wireDigest = toolSchemaDigest(wire);
    const membership = JSON.stringify(activeNames);
    const catalogChanged = catalogDigest !== this.catalogDigest;
    const schemaChanged = wireDigest !== this.wireDigest;
    const membershipChanged = membership !== this.activeMembership;
    let change: Change = "unchanged";
    if (!this.catalogGeneration) change = "initial";
    else if (schemaChanged) change = "schema";
    else if (catalogChanged) change = "catalog";
    else if (membershipChanged) change = "selection";

    if (catalogChanged) this.catalogGeneration += 1;
    if (schemaChanged || membershipChanged) this.activeSurfaceGeneration += 1;
    this.catalogDigest = catalogDigest;
    this.wireDigest = wireDigest;
    this.activeMembership = membership;
    return {
      catalogGeneration: this.catalogGeneration,
      activeSurfaceGeneration: this.activeSurfaceGeneration,
      wireSchemaDigest: wireDigest,
      change,
    };
  }
}
