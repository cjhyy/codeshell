export interface OpenPathOptions {
  /** The caller checked one file: a missing file or a folder in its place is an error. */
  requireFile?: boolean;
  /** The caller shows a file that is not opened directly inside the app itself. */
  inApp?: boolean;
  /** The person asked for the system browser, so a web page opens too. */
  webPage?: boolean;
}

/** Handed to its default app, left to the caller to show, or only shown in its folder. */
export type OpenPathResult = "opened" | "in-app" | "revealed";
