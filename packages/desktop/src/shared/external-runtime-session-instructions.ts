type SessionTarget = {
  sessionId: string;
  title: string;
  workspaceRoot: string;
};

export function externalRuntimeSessionInstructions(
  sessionId: string,
  brief: string | undefined,
  targets: readonly SessionTarget[] = [],
): string | undefined {
  // Opening or sending in a Session touches its title and last-active time.
  // Neither changes which other Sessions it can contact.
  const related = targets
    .filter((target) => target.sessionId !== sessionId)
    .map((target) => `- ${target.title}: ${target.sessionId} (${target.workspaceRoot})`)
    .sort();
  return (
    [
      brief && `CodeShell Session brief:\n${brief}`,
      related.length > 0 && `Related CodeShell Sessions:\n${related.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n") || undefined
  );
}
