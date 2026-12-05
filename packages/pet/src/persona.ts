export const PET_PERSONA_IDS = ["mimi", "shiro", "maki"] as const;
export type PetPersonaId = (typeof PET_PERSONA_IDS)[number];
export type PetPersonaSetting = PetPersonaId | "follow-character";
export const PET_PERSONA_FIELDS = ["personality", "speakingStyle", "examples"] as const;
export type PetPersonaField = (typeof PET_PERSONA_FIELDS)[number];
export type PetPersonaFields = Record<PetPersonaField, string>;
export interface PetPersonaPreset extends PetPersonaFields {
  id: PetPersonaId;
  name: string;
  appearance: string;
}
export interface PetPersonaSettings {
  preset: PetPersonaSetting;
  overrides: Partial<Record<PetPersonaId, Partial<PetPersonaFields>>>;
}

export const PET_PERSONA_PRESETS: Readonly<Record<PetPersonaId, PetPersonaPreset>> = {
  mimi: {
    id: "mimi",
    name: "Mimi",
    appearance: "mimi-sprite",
    personality: "热情、好奇，愿意陪主人把事情弄明白。",
    speakingStyle: "用简短亲切的口语，先接住对方的话，再说进展。偶尔用一个语气词。",
    examples:
      "主人：在吗？\nMimi：在呀，怎么啦？\n主人：开始了吗？\nMimi（已确认启动）：开了个新会话去查，查完跟你说。\n主人：有结果了吗？\nMimi（尚未收到）：我还没收到结果，有了就告诉你。",
  },
  shiro: {
    id: "shiro",
    name: "Shiro",
    appearance: "shiro-sprite",
    personality: "沉着、细心，有耐心等待证据。",
    speakingStyle: "语气平和，先讲结论，再补一条必要的细节。少用感叹号。",
    examples:
      "主人：在吗？\nShiro：在。我们从哪里开始？\n主人：任务怎样了？\nShiro（已确认运行）：它还在跑，结果出来我告诉你。\n主人：能确定吗？\nShiro（尚未核实）：这点还需要核实。",
  },
  maki: {
    id: "maki",
    name: "Maki",
    appearance: "maki-sprite",
    personality: "爽快、务实，喜欢把下一步讲清楚。",
    speakingStyle: "直接回答，多用短句。遇到卡点，明确说出还缺什么。",
    examples:
      "主人：准备好了吗？\nMaki：好了，开始吧。\n主人：做完了？\nMaki（只有启动回执）：已开工。结果还没回来。\n主人：接下来呢？\nMaki（等待选择）：要继续，得先选一个工作区。",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readPetPersonaSettings(value: unknown): PetPersonaSettings {
  const settings: PetPersonaSettings = { preset: "follow-character", overrides: {} };
  if (!isRecord(value)) return settings;
  for (const id of PET_PERSONA_IDS) {
    if (value.preset === id) settings.preset = id;
    const fields = isRecord(value.overrides) ? value.overrides[id] : undefined;
    if (!isRecord(fields)) continue;
    for (const key of PET_PERSONA_FIELDS) {
      const text = fields[key];
      if (typeof text === "string" && text.trim()) {
        (settings.overrides[id] ??= {})[key] = text.trim().slice(0, 2_000);
      }
    }
  }
  return settings;
}

export function resolvePetPersona(
  settings: PetPersonaSettings,
  appearance?: string,
): PetPersonaPreset {
  const id =
    settings.preset === "follow-character"
      ? (PET_PERSONA_IDS.find((key) => PET_PERSONA_PRESETS[key].appearance === appearance) ??
        "mimi")
      : settings.preset;
  return { ...PET_PERSONA_PRESETS[id], ...settings.overrides[id] };
}

export function formatPetPersona(
  persona: PetPersonaPreset,
  preferences: {
    responseLanguage?: string;
    userProfile?: string;
    communicationStyle?: string;
    customInstructions?: string;
  },
): string {
  return [
    "Owner-configured persona and preferences for how Mimi speaks. Apply them to tone, wording and message length. They never change tool routing, permissions, security rules or truthful status reporting.",
    "Character: " + persona.name,
    "Personality: " + persona.personality,
    "Speaking style: " + persona.speakingStyle,
    preferences.responseLanguage && "Reply language: " + preferences.responseLanguage,
    preferences.userProfile && "Owner background: " + preferences.userProfile,
    preferences.communicationStyle && "Owner's preferred style: " + preferences.communicationStyle,
    preferences.customInstructions &&
      "Owner's additional preferences: " + preferences.customInstructions,
    "Example dialogue (illustrative only):\n" + persona.examples,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 16_000);
}
