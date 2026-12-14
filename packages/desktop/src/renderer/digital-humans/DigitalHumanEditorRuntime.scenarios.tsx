// Runtime-preference scenarios, run by DigitalHumanEditorDialog.fixture.tsx so
// they share its dialog mocks instead of adding another module-mocked file.
import assert from "node:assert/strict";
import {
  SimpleSelect,
  type SimpleSelectOption,
  type SimpleSelectProps,
} from "@/components/ui/simple-select";
import type { RuntimeBase } from "../../shared/profile-runtime-bases";
import { componentProps } from "./fiberProps";
import type { DigitalHumanProfileEntry } from "./types";

export const RUNTIME_SCENARIOS = [
  "runtime-preserved",
  "runtime-wrap-initial",
  "runtime-base-switch-clears",
  "runtime-hint-adopt",
  "runtime-cancel-writes-nothing",
  "runtime-name-conflict",
] as const;

export const runtimeBases: RuntimeBase[] = [
  {
    id: "codex",
    label: "Codex",
    available: true,
    personaReachable: true,
    models: [
      { key: "codex/gpt-5", model: "gpt-5", label: "GPT-5", available: true },
      { key: "codex/gpt-5-mini", model: "gpt-5-mini", label: "GPT-5 mini", available: true },
    ],
  },
  {
    id: "claude-code",
    label: "Claude Code",
    available: true,
    personaReachable: true,
    models: [{ key: "claude-code/opus", model: "opus", label: "Opus", available: true }],
  },
  {
    id: "local-agent",
    label: "Local agent",
    available: true,
    personaReachable: false,
    personaReason: "no persona channel",
    models: [
      { key: "external-runtime/acp/local-agent/", model: "", label: "Local", available: true },
    ],
  },
];

/** Editor props for a runtime scenario, layered over the fixture's defaults. */
export function runtimeEditorProps(scenario: string, base: DigitalHumanProfileEntry) {
  const withRuntime: DigitalHumanProfileEntry = {
    ...base,
    runtime: { id: "codex", model: "gpt-5", effort: "high" },
    permissionCeiling: "default",
  };
  switch (scenario) {
    case "runtime-preserved":
    case "runtime-base-switch-clears":
      return { profile: withRuntime, runtimeBases };
    case "runtime-hint-adopt":
      return {
        profile: { ...base, runtimeHint: { id: "claude-code", model: "opus" } },
        runtimeBases,
      };
    default:
      return {
        profile: undefined,
        initialRuntime: { id: "codex", model: "gpt-5-mini" },
        runtimeBases,
      };
  }
}

interface Harness {
  container: unknown;
  saved: Array<Omit<DigitalHumanProfileEntry, "active">>;
  openChanges: boolean[];
  confirmCount: () => number;
  nodes: (node: any) => any[];
  props: (node: any) => Record<string, any>;
  textOf: (node: any) => string;
  update: (action: () => void) => Promise<void>;
  change: (id: string, value: string) => Promise<void>;
  submit: () => Promise<void>;
  requestClose: (open: boolean) => void;
}

export async function runRuntimeScenario(scenario: string, h: Harness) {
  const select = (label: string) => {
    const trigger = h.nodes(h.container).find((node) => h.props(node)["aria-label"] === label);
    assert.ok(trigger, `Expected select ${label}`);
    return componentProps<SimpleSelectProps>(trigger, SimpleSelect);
  };
  const pick = (label: string, value: string) => h.update(() => select(label).onChange(value));
  const { saved } = h;
  if (scenario === "runtime-preserved") {
    await h.change("digital-human-label", "Writer 2");
    await h.submit();
    assert.deepEqual(saved[0]?.runtime, { id: "codex", model: "gpt-5", effort: "high" });
    assert.equal(saved[0]?.permissionCeiling, "default");
  } else if (scenario === "runtime-wrap-initial") {
    assert.equal(select("执行底座").value, "codex");
    assert.equal(select("模型").value, "gpt-5-mini");
    await h.change("digital-human-label", "Coder");
    await h.change("digital-human-id", "coder");
    await h.submit();
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0]?.runtime, { id: "codex", model: "gpt-5-mini" });
  } else if (scenario === "runtime-base-switch-clears") {
    await pick("执行底座", "claude-code");
    assert.equal(select("模型").value, "", "Switching the base clears a model it may not offer");
    await h.submit();
    assert.deepEqual(saved[0]?.runtime, { id: "claude-code" });
    const option = (select("执行底座").options as SimpleSelectOption[]).find(
      (item) => item.value === "local-agent",
    );
    assert.equal(option?.disabled, true, "A base without a persona channel cannot be chosen");
    assert.equal(option?.description, "no persona channel");
  } else if (scenario === "runtime-hint-adopt") {
    await h.change("digital-human-label", "Imported");
    await h.submit();
    assert.equal(saved[0]?.runtime, undefined, "An imported hint is inert until adopted");
    assert.deepEqual(saved[0]?.runtimeHint, { id: "claude-code", model: "opus" });
    const adopt = h
      .nodes(h.container)
      .find((node) => node.tagName === "BUTTON" && h.textOf(node) === "采用这个建议");
    assert.ok(adopt, "Expected adopt");
    await h.update(() => h.props(adopt).onClick());
    await h.submit();
    assert.deepEqual(saved[1]?.runtime, { id: "claude-code", model: "opus" });
    assert.equal(saved[1]?.runtimeHint, undefined);
  } else if (scenario === "runtime-cancel-writes-nothing") {
    await h.update(() => h.requestClose(false));
    assert.deepEqual(saved, []);
    assert.equal(h.confirmCount(), 0, "An untouched wrap draft closes without a discard prompt");
    assert.deepEqual(h.openChanges, [false]);
  } else if (scenario === "runtime-name-conflict") {
    await h.change("digital-human-label", "Research");
    await h.change("digital-human-id", "researcher");
    assert.ok(h.textOf(h.container).includes("这个 ID 已存在"));
    await h.submit();
    assert.deepEqual(saved, [], "A duplicate id never overwrites the existing digital human");
  } else throw new Error(`Unknown runtime scenario: ${scenario}`);
}
