/** Only the paired Host's top-level panel page knows the per-view fragment.
 * Panel guests run in opaque sandboxed iframes. */
export interface NativePanelPrompt {
  sessionId: string;
  prompt: string;
  modelTraceSource: string;
}
export function readPanelRequest(
  raw: string,
  nonce: string,
  panelId: string | undefined,
  sessionId?: string,
) {
  if (!panelId || !sessionId || raw.length > 125000) return;
  try {
    const value = JSON.parse(raw);
    if (
      value?.kind !== "panel.submit" ||
      value.nonce !== nonce ||
      !Number.isSafeInteger(value.id) ||
      value.id < 1 ||
      value.sessionId !== sessionId ||
      value.modelTraceSource !== "panel:" + panelId ||
      typeof value.prompt !== "string" ||
      !value.prompt.trim() ||
      value.prompt.length > 20000
    )
      return;
    return {
      id: value.id as number,
      sessionId,
      prompt: value.prompt as string,
      modelTraceSource: "panel:" + panelId,
    };
  } catch {
    return;
  }
}
