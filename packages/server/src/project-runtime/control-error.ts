export class ProjectRegistryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Nothing can be said about who is signed in, so refuse without ending anyone's login. */
export class LoginsUnreadableError extends ProjectRegistryError {
  constructor(cause: unknown) {
    super(503, "登录记录暂时无法读取，请稍后重试。");
    this.cause = cause;
  }
}

export function isDiskFull(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}
