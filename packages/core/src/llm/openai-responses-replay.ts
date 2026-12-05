export interface OpenAIResponsesReplay {
  version: 1;
  connection: string;
  items: Array<
    | { kind: "message"; text: string }
    | { kind: "call"; id: string; name: string; arguments: string }
    | { kind: "reasoning"; id: string; encrypted: string }
  >;
}
