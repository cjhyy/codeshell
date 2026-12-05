/**
 * Per-section prompt caching.
 * Mirrors Claude Code's systemPromptSectionCache — each section cached independently.
 */

export interface PromptSection {
  name: string;
  compute: () => string | Promise<string>;
  cacheBreak?: boolean;
}

export interface ResolvedPromptSection {
  name: string;
  text: string;
}

export class SectionCache {
  private cache = new Map<string, string>();

  async resolve(sections: PromptSection[]): Promise<string[]> {
    return (await this.resolveNamed(sections)).map(({ text }) => text);
  }

  async resolveNamed(sections: PromptSection[]): Promise<ResolvedPromptSection[]> {
    const results: ResolvedPromptSection[] = [];
    for (const section of sections) {
      const { name, cacheBreak } = section;
      let text = cacheBreak ? undefined : this.cache.get(name);
      if (text === undefined) {
        text = await section.compute();
        this.cache.set(name, text);
      }
      if (text) results.push({ name, text });
    }
    return results;
  }

  invalidate(name?: string): void {
    if (name) {
      this.cache.delete(name);
    } else {
      this.cache.clear();
    }
  }

  has(name: string): boolean {
    return this.cache.has(name);
  }
}
