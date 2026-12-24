/** Access the canonical worker parameters captured by the desktop Pet tests. */
export function petProfileParams(params?: Record<string, unknown>): Record<string, unknown> {
  return (params?.profileParams ?? {}) as Record<string, unknown>;
}

export function petRuntimeWorld(params?: Record<string, unknown>): Record<string, unknown> {
  return petProfileParams(params).runtimeContext as Record<string, unknown>;
}
