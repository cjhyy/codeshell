// Test helper: read a component's live props from a rendered DOM node, so
// fixtures can drive composite controls (e.g. SimpleSelect) without module mocks.
export function componentProps<P>(node: unknown, component: unknown): P {
  const key = Object.keys(node as object).find((name) => name.startsWith("__reactFiber$"));
  let fiber = key ? (node as Record<string, any>)[key] : undefined;
  while (fiber && fiber.type !== component) fiber = fiber.return;
  if (!fiber) throw new Error("Component is not an ancestor of this node");
  return fiber.memoizedProps as P;
}
