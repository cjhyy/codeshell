import {
  joinContextListParts,
  type ContextListParts,
  type ContextSectionItem,
} from "../../context/context-ledger.js";
import { estimateStringTokens } from "../../context/token-counter.js";
import type { SkillDefinition } from "../../skills/scanner.js";

export interface SkillListingOptions {
  /** Estimated metadata budget: 1% of the context window, capped at 2,048. */
  maxContextTokens?: number;
  maxTokens?: number;
  preferredSkills?: readonly string[];
  declaredSkills?: readonly string[];
  /** Recent requests, most recent first; this does not imply successful execution. */
  recentSkills?: readonly string[];
  task?: string;
}

export function skillMetadataText(text: string, maxLength = 2_048): string {
  return text
    .slice(0, maxLength)
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim();
}

function terms(text: string): string[] {
  const normalized = text.slice(0, 8_192).toLowerCase();
  const words = normalized.match(/[\p{L}\p{N}_+#.-]+/gu) ?? [];
  return [
    ...new Set(
      words.flatMap((word) => {
        if (
          !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(
            word,
          ) ||
          word.length < 2
        )
          return [word];
        return Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2));
      }),
    ),
  ].slice(0, 128);
}

const UNGROUPED = "用户 / 项目";

function listingGroup(name: string): string {
  const colon = name.indexOf(":");
  return colon > 0 ? name.slice(0, colon) : UNGROUPED;
}

function compareNames(a: SkillDefinition, b: SkillDefinition): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Local metadata ranking only; never reads skill bodies or changes visibility. */
export function rankSkillsForDiscovery(
  skills: readonly SkillDefinition[],
  options: SkillListingOptions = {},
): SkillDefinition[] {
  const preferred = new Set(options.preferredSkills);
  const declared = new Set(options.declaredSkills);
  const recent = new Map((options.recentSkills ?? []).map((name, i) => [name, i]));
  const query = terms(options.task ?? "");
  const groupCounts = new Map<string, number>();
  return [...skills]
    .sort(compareNames)
    .map((skill) => {
      const metadata = `${skill.name} ${skillMetadataText(skill.description)}`.toLowerCase();
      const score = query.reduce((sum, term) => sum + Number(metadata.includes(term)), 0);
      const tier = preferred.has(skill.name)
        ? 0
        : skill.source === "project"
          ? 1
          : declared.has(skill.name) || skill.source === "panel-app"
            ? 2
            : recent.has(skill.name)
              ? 3
              : score > 0
                ? 4
                : skill.source === "user"
                  ? 5
                  : 6;
      const recency = recent.get(skill.name) ?? Number.MAX_SAFE_INTEGER;
      // Among exact priority ties, serve each namespace once before its second skill.
      const group = `${tier}:${score}:${recency}:${listingGroup(skill.name)}`;
      const round = groupCounts.get(group) ?? 0;
      groupCounts.set(group, round + 1);
      return { skill, tier, score, recency, round };
    })
    .sort(
      (a, b) => a.tier - b.tier || b.score - a.score || a.recency - b.recency || a.round - b.round,
    )
    .map(({ skill }) => skill);
}

export function skillListingBudget(options: SkillListingOptions = {}): number {
  const context = options.maxContextTokens ?? 128_000;
  const budget = context * 0.01;
  const requested = options.maxTokens ?? budget;
  return Number.isFinite(budget) && Number.isFinite(requested)
    ? Math.max(0, Math.min(2_048, Math.floor(budget), Math.floor(requested)))
    : 0;
}

/** Prefer a whole word when the limit falls in one; also works for unspaced text. */
function descriptionPrefix(description: string, limit: number): string {
  if (description.length <= limit) return description;
  const space = description.lastIndexOf(" ", limit);
  const end = space >= limit / 2 ? space : limit;
  return description
    .slice(0, end)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
}

/**
 * The listing as header + one item per line + footer, so a caller can report a
 * single added or changed skill. Skill rows are identified by skill name;
 * group headings and the blank lines between groups are structural. Null when
 * no listing fits the budget (or there are no skills).
 */
export function buildSkillListingParts(
  skills: readonly SkillDefinition[],
  options: SkillListingOptions = {},
): ContextListParts | null {
  if (skills.length === 0) return null;
  const budget = skillListingBudget(options);
  const ranked = rankSkillsForDiscovery(skills, options);
  const selected = new Map<SkillDefinition, ContextSectionItem>();
  const parts = (): ContextListParts => {
    const groups = new Map<string, ContextSectionItem[]>();
    for (const [skill, row] of [...selected].sort(([a], [b]) => compareNames(a, b))) {
      const group = listingGroup(skill.name);
      const rows = groups.get(group) ?? [];
      rows.push(row);
      groups.set(group, rows);
    }
    const items: ContextSectionItem[] = [];
    for (const [group, rows] of [...groups].sort(([a], [b]) =>
      a === UNGROUPED ? -1 : b === UNGROUPED ? 1 : a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (items.length > 0) items.push({ id: `--- ${group}`, text: "", structural: true });
      items.push({ id: `## ${group}`, text: `## ${group} (${rows.length})`, structural: true });
      items.push(...rows);
    }
    const omitted = skills.length - selected.size;
    return {
      header: "# Available Skills\n\n",
      items,
      footer: `${items.length > 0 ? "\n\n" : ""}${omitted ? `${omitted} more skills omitted. ` : ""}Use Skill({query: "keywords"}) to search metadata, then Skill({skill: "exact-name"}) to load instructions.`,
    };
  };
  const fits = (listing: ContextListParts): boolean =>
    estimateStringTokens(joinContextListParts(listing)) <= budget;
  if (!fits(parts())) return null;
  for (const skill of ranked) {
    selected.set(skill, { id: skill.name, text: `- ${skill.name}:` });
    if (!fits(parts())) selected.delete(skill);
  }
  if (!selected.size) return null;

  const listing = parts();
  const descriptions = [...selected]
    .map(([skill, row]) => ({
      row,
      nameOnly: row.text,
      description: skillMetadataText(skill.description),
    }))
    .filter(({ description }) => description.length > 0);
  // Reserve a useful prefix for everyone. Narrow crowded listings together
  // before spending any spare budget on a higher-ranked skill.
  const allPreviewsFit = [80, 40, 20].some((limit) => {
    for (const { row, nameOnly, description } of descriptions) {
      row.text = `${nameOnly} ${descriptionPrefix(description, limit)}`;
    }
    return fits(listing);
  });
  if (!allPreviewsFit) {
    for (const { row, nameOnly } of descriptions) row.text = nameOnly;
  }
  for (const { row, nameOnly, description } of descriptions) {
    const preview = row.text;
    // If even the shortest previews overflow, allocate just those in rank order.
    const candidates = allPreviewsFit
      ? [description, descriptionPrefix(description, 160)]
      : [descriptionPrefix(description, 20)];
    for (const candidate of candidates) {
      const text = `${nameOnly} ${candidate}`;
      if (text.length <= preview.length) break;
      row.text = text;
      if (fits(listing)) break;
      row.text = preview;
    }
  }
  return listing;
}

/** Read-only metadata discovery with the same scanner visibility as invocation. */
export function searchSkillMetadata(
  skills: readonly SkillDefinition[],
  query: string,
  offset = 0,
  limit = 10,
): string {
  const queryTerms = terms(query);
  const normalizedQuery = skillMetadataText(query, 1_024).toLowerCase();
  const matching = skills.filter((skill) => {
    const metadata = `${skill.name} ${skillMetadataText(skill.description)}`.toLowerCase();
    return (
      normalizedQuery.length === 0 ||
      (queryTerms.length > 0
        ? queryTerms.some((term) => metadata.includes(term))
        : metadata.includes(normalizedQuery))
    );
  });
  const ranked = rankSkillsForDiscovery(matching, { task: query });
  const results: { name: string; description: string; source: SkillDefinition["source"] }[] = [];
  for (const skill of ranked.slice(offset, offset + limit)) {
    const row = {
      name: skill.name,
      description: skillMetadataText(skill.description, 320),
      source: skill.source,
    };
    if (JSON.stringify([...results, row]).length > 6_144) break;
    results.push(row);
  }
  const nextOffset = offset + results.length;
  return JSON.stringify({
    results,
    total: ranked.length,
    nextOffset: nextOffset < ranked.length && results.length > 0 ? nextOffset : null,
  });
}
