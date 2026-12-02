/** Window ownership is installed when the desktop runtime starts. */
export interface BrowserHostHooks {
  ownerWebContentsId?(sessionId: string): number | undefined;
}

let installed: BrowserHostHooks | undefined;

export function installBrowserHostHooks(hooks: BrowserHostHooks | undefined): void {
  installed = hooks;
}

export function browserHostHooks(): BrowserHostHooks | undefined {
  return installed;
}
