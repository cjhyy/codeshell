/** IDs are opaque strings. JSON round trips restore Object.prototype, so copy
 * ordinary records once, preserving even own keys such as "__proto__". */
export function idTable<T>(source?: Record<string, T>): Record<string, T> {
  if (source && Object.getPrototypeOf(source) === null) return source;
  return Object.assign(Object.create(null), source);
}
