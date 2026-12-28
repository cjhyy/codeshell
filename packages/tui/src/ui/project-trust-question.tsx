/**
 * Asks whether a project's own settings may take effect. Mounted on its own, like the
 * onboarding wizard: the settings the main UI starts from depend on the answer.
 */
import { useRef, useState } from "react";
import render from "../render/root.js";
import { Box, Text, useApp, useInput } from "../render/index.js";
import { ThemeProvider } from "./theme.js";

export type ProjectTrustAnswer = "trusted" | "untrusted" | "exit";

interface Question {
  project: string;
  /** The folder the settings are in, when it is a worktree of the project. */
  worktree?: string;
  /** What the settings change, one entry per kind. */
  settings: string[];
}

const OPTIONS: Array<{ label: string; answer: ProjectTrustAnswer }> = [
  { label: "Trust and continue", answer: "trusted" },
  { label: "View only (project settings off)", answer: "untrusted" },
  { label: "Exit", answer: "exit" },
];

function ProjectTrustQuestion({
  project,
  worktree,
  settings,
  onAnswer,
}: Question & { onAnswer: (answer: ProjectTrustAnswer) => void }) {
  const { exit } = useApp();
  // Not on "Trust": keys typed before the question was there must not trust anything.
  const [cursor, setCursor] = useState(1);
  // Keys that arrive together are handled before the next render.
  const selected = useRef(cursor);
  const answer = (value: ProjectTrustAnswer) => {
    onAnswer(value);
    exit();
  };
  const move = (step: number) => {
    selected.current = (selected.current + step + OPTIONS.length) % OPTIONS.length;
    setCursor(selected.current);
  };
  useInput((_input, key) => {
    if (key.upArrow) move(-1);
    else if (key.downArrow) move(1);
    else if (key.return) answer(OPTIONS[selected.current]!.answer);
    else if (key.escape) answer("exit");
  });

  return (
    <Box flexDirection="column" marginLeft={1} marginY={1}>
      <Text bold>Do you trust this project?</Text>
      <Text>{project}</Text>
      {worktree && <Text>{`and its worktree ${worktree}`}</Text>}
      <Box flexDirection="column" marginTop={1}>
        <Text>It has its own settings, which take effect only if you trust it:</Text>
        {settings.map((entry) => (
          <Text key={entry}>{`  • ${entry}`}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {OPTIONS.map(({ label }, index) => (
          <Text
            key={label}
            bold={index === cursor}
            color={index === cursor ? "ansi:cyan" : undefined}
          >
            {`${index === cursor ? "❯" : " "} ${label}`}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text dim>
          Your choice is remembered, in the desktop app too. Change it with "code-shell trust".
        </Text>
      </Box>
    </Box>
  );
}

export async function askProjectTrust(question: Question): Promise<ProjectTrustAnswer> {
  // Without it the process could end before the question listens for keys.
  const keepAlive = setInterval(() => {}, 2_147_483_647);
  let answer: ProjectTrustAnswer | undefined;
  try {
    const instance = await render(
      <ThemeProvider>
        <ProjectTrustQuestion {...question} onAnswer={(given) => (answer ??= given)} />
      </ThemeProvider>,
      {
        stdout: process.stdout,
        stdin: process.stdin,
        stderr: process.stderr,
        exitOnCtrlC: true,
        patchConsole: false,
      },
    );
    await instance.waitUntilExit();
    instance.cleanup();
  } finally {
    clearInterval(keepAlive);
  }
  // Ctrl+C ends the question without an answer.
  return answer ?? "exit";
}
