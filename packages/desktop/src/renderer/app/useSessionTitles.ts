import { useMemo } from "react";
import { useSessionIndices } from "../app/useSessionIndices";

export function useSessionTitles() {
  const { sessionIndices } = useSessionIndices();
  return useMemo(
    () =>
      new Map(
        Object.values(sessionIndices).flatMap((index) =>
          index.sessions.map((row) => [row.id, row.title] as const),
        ),
      ),
    [sessionIndices],
  );
}
