import { createExternalRuntimeHostSubmission } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

type Submission = Parameters<typeof createExternalRuntimeHostSubmission>[0];

/** Add Mimi's authority checks to the existing submission, including the
 * actual input queue slot. Keep the original owner/epoch and receipt hooks. */
export function mimiWorkSubmission(deps: Submission) {
  const ordinary = createExternalRuntimeHostSubmission(deps);
  return {
    ...ordinary,
    run: (params: Record<string, unknown>, check?: (prepared: boolean) => Promise<void>) => {
      if (!check) return ordinary.run(params);
      return createExternalRuntimeHostSubmission({
        ...deps,
        control: () => {
          const control = deps.control();
          return (
            control && {
              epoch: control.epoch,
              lookupSubmission: control.lookupSubmission.bind(control),
              stop: control.stop.bind(control),
              interrupt: control.interrupt.bind(control),
              prepareSubmission: async (...args) => {
                await check(false);
                return control.prepareSubmission(...args);
              },
              send: (sessionId, input, owner, goal, hooks) => {
                if (!hooks) throw Error("缺少派活提交检查。");
                return control.send(sessionId, input, owner, goal, {
                  ...hooks,
                  beforeInput: async () => {
                    await check(true);
                    await hooks.beforeInput();
                  },
                });
              },
            }
          );
        },
      }).run(params);
    },
  };
}
