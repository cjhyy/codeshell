import { repositoryCheckout } from "@cjhyy/code-shell-core/internal/panel-console";

export type LinkedWorktree = NonNullable<ReturnType<typeof repositoryCheckout>>;

export function linkedWorktree(dir: string): LinkedWorktree | undefined {
  const checkout = repositoryCheckout(dir);
  return checkout?.root !== checkout?.repository ? checkout : undefined;
}
