import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";

/** Git as the author of a fixture repository runs it, whatever repository or settings this process has. */
export function fixtureGit(cwd: string, ...args: string[]): string {
  const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  return execFileSync("git", [...author, "-c", "protocol.file.allow=always", ...args], {
    cwd,
    env: { ...Object.fromEntries(inherited), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A repository with one commit: `notes.txt`, converted and filtered by `mark` if one is set up. */
export function fixtureRepository(directory: string): string {
  mkdirSync(directory, { recursive: true });
  fixtureGit(directory, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(directory, ".gitattributes"), "*.txt filter=mark diff=mark\n");
  writeFileSync(join(directory, "notes.txt"), "first\n");
  fixtureGit(directory, "add", "--all");
  fixtureGit(directory, "commit", "--quiet", "-m", "first");
  return directory;
}

/** Where a repository's own settings can name a program, with one that reading its status starts. */
const SETTINGS = {
  "a file monitor": (repository: string, program: string) => {
    fixtureGit(repository, "config", "core.fsmonitor", program);
  },
  "a content filter": (repository: string, program: string) => {
    fixtureGit(repository, "config", "filter.mark.clean", program);
  },
  "an included file": (repository: string, program: string) => {
    fixtureGit(repository, "config", "include.path", "shared");
    fixtureGit(repository, "config", "--file", ".git/shared", "filter.mark.clean", program);
  },
  "a submodule": (repository: string, program: string) => {
    const module = fixtureRepository(`${repository}-module`);
    fixtureGit(repository, "submodule", "--quiet", "add", module, "module");
    fixtureGit(repository, "commit", "--quiet", "-m", "module");
    fixtureGit(join(repository, "module"), "config", "filter.mark.clean", program);
  },
};

export type ProgramSetting = keyof typeof SETTINGS;
export const PROGRAM_SETTINGS = Object.keys(SETTINGS) as ProgramSetting[];

/** A program that passes its input through and leaves a mark. */
export function markingProgram(directory: string) {
  const mark = join(directory, "ran");
  const program = join(directory, "mark");
  mkdirSync(directory, { recursive: true });
  writeFileSync(program, `#!/bin/sh\necho ran >> '${mark}'\ncat "$@"\n`);
  chmodSync(program, 0o755);
  return {
    program,
    /** Whether it ran since the last call. */
    ran: () => {
      const ran = existsSync(mark);
      rmSync(mark, { force: true });
      return ran;
    },
  };
}

/**
 * A repository in `directory` whose settings name a marking program. Its tracked
 * files changed without changing size, so that Git reads their content each time.
 */
export function repositoryNamingProgram(directory: string, setting: ProgramSetting) {
  const { program, ran } = markingProgram(`${directory}-program`);
  fixtureRepository(directory);
  SETTINGS[setting](directory, program);
  for (const file of ["notes.txt", "module/notes.txt"])
    if (existsSync(join(directory, file))) writeFileSync(join(directory, file), "other\n");
  writeFileSync(join(directory, "new.md"), "new\n");
  ran();
  return { directory, program, ran };
}
