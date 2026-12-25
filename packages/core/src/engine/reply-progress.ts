import { modelStepStatus } from "../llm/stop-reason.js";
import type { Transcript } from "../session/transcript.js";
import type { LLMResponse, Message, StreamCallback } from "../types.js";
import { assistantHistoryContent } from "./assistant-history-content.js";

/** Follows a reply that the run ended on before the model had finished it. */
export const UNFINISHED_REPLY_REMINDER =
  "<system-reminder>Your reply above ended before it was finished: it was stopped, failed or " +
  "reached the output limit. The user has seen all of it. If asked to go on, continue from " +
  "where it ends instead of starting over.</system-reminder>";

/** How far the latest model request got: what the user has read, what history holds. */
export class ReplyProgress {
  /** Reply text the request has streamed. */
  text = "";
  /** The transcript has the whole reply. */
  private recorded = false;

  reset(): void {
    this.text = "";
    this.recorded = false;
  }

  /** Follow a new request through its stream events. */
  track(onStream: StreamCallback | undefined): StreamCallback {
    this.reset();
    return (event) => {
      if (event.type === "text_delta") this.text += event.text;
      return onStream?.(event);
    };
  }

  readonly markRecorded = (): void => {
    this.recorded = true;
  };

  /** What a request that broke off got to, as the response it did not return. */
  cutOff(): LLMResponse {
    return { text: this.text, toolCalls: [], stopReason: "length" };
  }

  /** Make the reply part of the conversation, wherever it is not yet. */
  keep(
    response: LLMResponse,
    messages: Message[],
    transcript: Transcript,
  ): "finished" | "unfinished" | undefined {
    if (!response.text.trim()) return undefined;
    const finished =
      this.recorded || (modelStepStatus(response) === "complete" && !response.toolCalls.length);
    const content = finished ? assistantHistoryContent(response, []) : response.text;
    messages.push({ role: "assistant", content });
    if (!this.recorded) transcript.appendMessage("assistant", content);
    return finished ? "finished" : "unfinished";
  }
}
