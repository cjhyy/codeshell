import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { stripVTControlCharacters } from "node:util";
import { dictate } from "../../voice/index.js";

export function useVoiceInput(
  cwd: string,
  sessionId: string | undefined,
  selected: RefObject<string | undefined>,
  setInput: Dispatch<SetStateAction<string>>,
) {
  const capture = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      capture.current?.abort();
      capture.current = null;
    },
    [cwd, sessionId],
  );
  const [revision, setRevision] = useState(0);
  const voiceInput = useCallback(
    async (arg: string, status: (message: string) => void) => {
      const option = arg.trim();
      if (option === "cancel") {
        const active = capture.current;
        if (active) {
          active.abort();
          capture.current = null;
        }
        status(active ? "Dictation cancelled." : "No dictation is active.");
        return;
      }
      const seconds = option ? Number(option) : 10;
      if (
        (option && !/^\d+$/.test(option)) ||
        !Number.isInteger(seconds) ||
        seconds < 1 ||
        seconds > 60
      ) {
        status("Usage: /voice [seconds (1–60)|cancel]");
        return;
      }
      if (capture.current) {
        status("Dictation is already active. Use /voice cancel to discard.");
        return;
      }
      const active = new AbortController();
      capture.current = active;
      const current = () => capture.current === active && selected.current === sessionId;
      try {
        const text = await dictate(cwd, seconds, active.signal, (message) => {
          if (current()) status(message);
          else active.abort();
        });
        if (!current()) return;
        const words = stripVTControlCharacters(text);
        if (!words.trim()) {
          status("No speech detected.");
          return;
        }
        setInput((draft) => draft + (draft && !/\s$/.test(draft) ? " " : "") + words);
        setRevision((value) => value + 1);
        status("Dictation added to your draft.");
      } catch (error) {
        if (current() && !active.signal.aborted)
          status(
            `Dictation failed: ${stripVTControlCharacters(error instanceof Error ? error.message : String(error))}`,
          );
      } finally {
        if (capture.current === active) capture.current = null;
      }
    },
    [cwd, sessionId, selected, setInput],
  );
  return { voiceInput, revision };
}
