import { z } from "zod";

/** The editor and each settings layer use the same validation for these limits. */
export const permissionsSchema = z
  .object({
    defaultMode: z
      .enum(["default", "acceptEdits", "dontAsk", "bypassPermissions", "auto", "plan"])
      .default("default"),
    rules: z
      .array(
        z.object({
          tool: z.string(),
          mcp: z.object({ server: z.string(), tool: z.string() }).optional(),
          argsPattern: z.record(z.string(), z.string()).optional(),
          decision: z.enum(["allow", "deny", "ask"]),
          reason: z.string().optional(),
        }),
      )
      .default([]),
  })
  .prefault({});

export const sandboxSchema = z
  .object({
    mode: z.enum(["off", "auto", "seatbelt", "bwrap"]).optional(),
    profile: z.literal("offline-shell").optional(),
    writableRoots: z.array(z.string()).optional(),
    deniedReads: z.array(z.string()).optional(),
    network: z.enum(["allow", "deny"]).optional(),
  })
  .optional();

/** Only a field path may cross into the notice. Never echo a setting's value. */
export function invalidLimitSetting(section: "permissions" | "sandbox", data: unknown) {
  if (data == null) return undefined;
  const schema = section === "permissions" ? permissionsSchema : sandboxSchema;
  const result = schema.safeParse(data);
  if (result.success) return undefined;
  const path = result.error.issues[0]?.path ?? [];
  return section + path.map((part) => typeof part === "number" ? `[${part}]` : "." + String(part)).join("");
}
