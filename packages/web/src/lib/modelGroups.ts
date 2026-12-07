/** Group configured connections for display without changing their identity or labels. */
export function groupModelOptions<T extends { provider: string }>(
  options: readonly T[],
  providerOf: (option: T) => string = (option) => option.provider,
) {
  const groups = new Map<string, { provider: string; options: T[] }>();
  for (const option of options) {
    const provider = providerOf(option);
    let group = groups.get(provider);
    if (!group) {
      group = { provider, options: [] };
      groups.set(provider, group);
    }
    group.options.push(option);
  }
  return [...groups.values()];
}
