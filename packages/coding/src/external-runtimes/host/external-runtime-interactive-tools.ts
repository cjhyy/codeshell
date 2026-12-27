import type { BuiltinTool, ToolContext } from "@cjhyy/code-shell-core/extension";
import { bindApprovedPanelTool } from "./external-runtime-panel-binding.js";

type MainToolHandler = NonNullable<BuiltinTool["executeOnInteractiveHost"]>;
type MainContext = Parameters<MainToolHandler>[1];
type MainBindings = Omit<
  MainContext,
  "signal" | "streamCallback" | "modelSupportsVision" | "beginUserDecisionWait"
>;

/** Data passed from an admitted tool call. Session identity and host capabilities are bound locally. */
export interface ExternalMainToolRequest {
  name: string;
  args: Record<string, unknown>;
  modelSupportsVision: boolean;
  /** This call's own ToolContext.approvalBinding; Main refuses one it cannot honour. */
  approvalBinding?: unknown;
}

export type ExternalMainToolDispatch = (
  request: ExternalMainToolRequest,
  call: Pick<ToolContext, "signal" | "streamCallback" | "beginUserDecisionWait"> & {
    askUser?: ToolContext["askUser"];
    beforeUserDecision?(signal?: AbortSignal): Promise<void>;
  },
) => ReturnType<MainToolHandler>;

/** Bind only this catalog's interactive handlers to the Main-owned session. */
export function createExternalMainToolDispatch(
  catalog: readonly BuiltinTool[],
  bindings: (owner?: ToolContext["askUser"]) => MainBindings,
  captureAuthority: () => () => boolean,
): ExternalMainToolDispatch {
  const handlers = new Map(
    catalog.flatMap((tool) =>
      tool.executeOnInteractiveHost
        ? [[tool.definition.name, tool.executeOnInteractiveHost] as const]
        : [],
    ),
  );
  return async (
    { name, args, modelSupportsVision, approvalBinding },
    { signal, streamCallback, beginUserDecisionWait, beforeUserDecision, askUser },
  ) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error("Tool is not registered on this interactive host");
    const isCurrent = captureAuthority();
    let open = true;
    function assertActive() {
      signal?.throwIfAborted();
      if (!open || !isCurrent()) throw new Error("External runtime authority was revoked");
    }
    assertActive();
    const context = bindings(askUser);
    // A binding only narrows what this call may run; it never grants anything.
    const approved =
      approvalBinding === undefined
        ? {}
        : { panels: bindApprovedPanelTool(name, approvalBinding, context.panels) };
    try {
      const result = await handler(args, {
        ...context,
        ...approved,
        signal,
        modelSupportsVision,
        beginUserDecisionWait,
        askUser:
          context.askUser &&
          (async (question, options) => {
            assertActive();
            const wait = beginUserDecisionWait?.();
            try {
              const signals = [signal, options?.signal, wait?.signal].filter(
                (value): value is AbortSignal => !!value,
              );
              const questionSignal = signals.length ? AbortSignal.any(signals) : undefined;
              if (beforeUserDecision) await beforeUserDecision(questionSignal);
              questionSignal?.throwIfAborted();
              assertActive();
              const answer = await context.askUser!(question, {
                ...options,
                signal: questionSignal,
              });
              questionSignal?.throwIfAborted();
              assertActive();
              return answer;
            } finally {
              wait?.finish();
            }
          }),
        injectCredentialToBrowser:
          context.injectCredentialToBrowser &&
          ((...args) => {
            assertActive();
            return context.injectCredentialToBrowser!(...args);
          }),
        streamCallback:
          streamCallback &&
          ((event) => {
            if (open && !signal?.aborted && isCurrent()) return streamCallback(event);
          }),
      });
      assertActive();
      return result;
    } finally {
      open = false;
    }
  };
}

/** Keep every catalog declaration and replace only the executor at the host boundary. */
export function delegateExternalMainTools(
  catalog: readonly BuiltinTool[],
  dispatch: ExternalMainToolDispatch,
): BuiltinTool[] {
  return catalog.map((tool) => {
    if (!tool.executeOnInteractiveHost) return tool;
    const { definition, exposure } = tool;
    return {
      definition,
      exposure,
      execute: (args, context) => {
        const { __signal, ...input } = args;
        return dispatch(
          {
            name: definition.name,
            args: input,
            modelSupportsVision: context?.modelSupportsVision === true,
            ...(context?.approvalBinding === undefined
              ? {}
              : { approvalBinding: context.approvalBinding }),
          },
          {
            signal: context?.signal ?? (__signal instanceof AbortSignal ? __signal : undefined),
            streamCallback: context?.streamCallback,
            beginUserDecisionWait: context?.beginUserDecisionWait,
            askUser: context?.askUser,
          },
        );
      },
    };
  });
}
