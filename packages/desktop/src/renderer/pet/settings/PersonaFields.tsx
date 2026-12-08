import { useEffect, useRef, useState } from "react";
import type {
  PetPersonaField,
  PetPersonaId,
  PetPersonaSetting,
  PetPersonaSettings,
} from "@cjhyy/code-shell-pet/protocol";
import type { PetPersonaEditorData } from "../../../preload/pet-api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "../../i18n";
import { useToast } from "../../ui/ToastProvider";
import { writeSettings } from "../../settingsBus";
import { useTargetedDebouncedSave } from "../../settings/useTargetedDebouncedSave";

const labels = {
  personality: "pet.settings.personaPersonality",
  speakingStyle: "pet.settings.personaStyle",
  examples: "pet.settings.personaExamples",
} as const;
const fields = Object.keys(labels) as PetPersonaField[];
type Edit =
  | { preset: PetPersonaSetting }
  | { id: PetPersonaId; field: PetPersonaField; value: string | null };
let writes: Promise<void> = Promise.resolve();

export function pendingPersonaWrites(): Promise<void> {
  return writes;
}

export function PersonaFields({
  initial,
  appearance,
}: {
  initial: PetPersonaEditorData;
  appearance?: string;
}) {
  const { t } = useT();
  const toast = useToast();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [draft, setDraft] = useState<PetPersonaSettings>(initial.settings);
  const dirty = useRef(new Map<string, Edit>());
  useEffect(() => {
    setDraft((current) => {
      if (!dirty.current.size) return initial.settings;
      const overrides = { ...initial.settings.overrides };
      let preset = initial.settings.preset;
      for (const edit of dirty.current.values()) {
        if ("preset" in edit) preset = current.preset;
        else {
          const local = current.overrides[edit.id]?.[edit.field];
          const next = { ...overrides[edit.id] };
          if (local === undefined) delete next[edit.field];
          else next[edit.field] = local;
          overrides[edit.id] = next;
        }
      }
      return { preset, overrides };
    });
  }, [initial]);
  const presets = Object.values(initial.presets);
  const active =
    initial.presets[
      draft.preset === "follow-character"
        ? (presets.find((preset) => preset.appearance === appearance)?.id ?? "mimi")
        : draft.preset
    ];
  const overrides = draft.overrides[active.id] ?? {};

  const save = (edits: Map<string, Edit>) => {
    const patch: {
      preset?: PetPersonaSetting;
      overrides?: Partial<Record<PetPersonaId, Partial<Record<PetPersonaField, string | null>>>>;
    } = {};
    for (const edit of edits.values()) {
      if ("preset" in edit) patch.preset = edit.preset;
      else ((patch.overrides ??= {})[edit.id] ??= {})[edit.field] = edit.value;
    }
    const operation = writes
      .then(() => writeSettings("user", { pet: { persona: patch } }))
      .then(() => {
        for (const [key, value] of edits)
          if (dirty.current.get(key) === value) dirty.current.delete(key);
      });
    writes = operation.catch(() => {});
    return operation.catch((error: unknown) => {
      if (!mounted.current)
        toast({
          message: t("pet.settings.personalizationSaveFailed"),
          detail: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      throw error;
    });
  };
  const { schedule, flush, error } = useTargetedDebouncedSave("user:pet-persona", save);
  const select = (preset: PetPersonaSetting) => {
    setDraft((value) => ({ ...value, preset }));
    dirty.current.set("preset", { preset });
    schedule(new Map(dirty.current));
    flush();
  };
  const editFields = (changes: Partial<Record<PetPersonaField, string | null>>) => {
    const next = { ...overrides };
    for (const field of fields) {
      const value = changes[field];
      if (value === undefined) continue;
      if (value === null) delete next[field];
      else next[field] = value;
      dirty.current.set(active.id + "/" + field, {
        id: active.id,
        field,
        value: value?.trim() || null,
      });
    }
    setDraft((value) => ({ ...value, overrides: { ...value.overrides, [active.id]: next } }));
    schedule(new Map(dirty.current));
  };
  return (
    <div className="grid gap-4" data-pet-persona={active.id}>
      <div className="grid gap-2">
        <Label htmlFor="pet-persona-preset">{t("pet.settings.personaLabel")}</Label>
        <SimpleSelect<PetPersonaSetting>
          value={draft.preset}
          onChange={select}
          triggerProps={{ id: "pet-persona-preset" }}
          ariaLabel={t("pet.settings.personaLabel")}
          options={[
            {
              value: "follow-character",
              label: t("pet.settings.personaFollow", {
                name: presets.find((p) => p.appearance === appearance)?.name ?? "Mimi",
              }),
            },
            ...presets.map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
      </div>
      {fields.map((field) => (
        <div key={active.id + field} className="grid gap-2">
          <Label htmlFor={"pet-persona-" + field}>{t(labels[field])}</Label>
          <Textarea
            id={"pet-persona-" + field}
            maxLength={2_000}
            value={overrides[field] ?? active[field]}
            className="min-h-20 resize-y leading-relaxed"
            onChange={(event) => editFields({ [field]: event.target.value })}
            onBlur={() => {
              if (overrides[field] !== undefined && !overrides[field]?.trim())
                editFields({ [field]: null });
              flush();
            }}
          />
        </div>
      ))}
      <Button
        type="button"
        className="justify-self-start"
        variant="outline"
        disabled={!Object.keys(overrides).length}
        onClick={() => {
          editFields({ personality: null, speakingStyle: null, examples: null });
          flush();
        }}
      >
        {t("pet.settings.personaReset", { name: active.name })}
      </Button>
      {error && (
        <div role="alert" className="grid gap-2 text-sm text-status-err">
          {t("pet.settings.personalizationSaveFailed")} {error}
          <Button
            type="button"
            className="justify-self-start"
            onClick={() => {
              schedule(new Map(dirty.current));
              flush();
            }}
          >
            {t("ext.common.retry")}
          </Button>
        </div>
      )}
    </div>
  );
}
