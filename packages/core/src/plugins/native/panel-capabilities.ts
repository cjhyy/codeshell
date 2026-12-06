export type NativePanelCapability = "panels" | `panel:${string}`;

export function isNativePanelCapability(value: string): value is NativePanelCapability {
  return value === "panels" || /^panel:[a-z][a-z0-9-]{0,63}$/.test(value);
}
