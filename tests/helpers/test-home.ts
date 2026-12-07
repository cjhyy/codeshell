import { join } from "node:path";

/** Point OS-home resources and CodeShell profile data at the same test fixture. */
export function setTestHome(home: string): () => void {
  const previousHome = process.env.HOME;
  const previousProfile = process.env.CODE_SHELL_HOME;
  process.env.HOME = home;
  process.env.CODE_SHELL_HOME = join(home, ".code-shell");
  return () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previousProfile;
  };
}
