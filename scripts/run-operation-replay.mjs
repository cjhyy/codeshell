import assert from "node:assert/strict";

/** Play deterministic Run inputs through a real Engine. Each phase gets a cold Engine. */
export async function runOperationReplay({ phases, createEngine, onResult }) {
  let turns = 0;
  const reasons = {};
  for (const phase of phases) {
    const engine = createEngine();
    try {
      for (const { name, input, options, expectReason } of phase) {
        const result = await engine.run(input, options);
        assert.equal(result.reason, expectReason, name + " terminal status");
        await onResult?.(name, result);
        reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
        turns++;
      }
    } finally {
      await engine.dispose();
    }
  }
  return { phases: phases.length, turns, reasons };
}
