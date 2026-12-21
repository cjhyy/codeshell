/** The workspace and session have already been authorized by Main. */
export function resolvePersistedBrowserBucket({
  sessionId,
  projectKey,
  requestedBucket,
}: {
  sessionId: string;
  projectKey: string;
  requestedBucket?: string;
}) {
  const canonical = projectKey + "::" + sessionId;
  if (requestedBucket !== undefined && requestedBucket !== canonical)
    throw new Error("browser bucket does not match the saved conversation");
  return canonical;
}
