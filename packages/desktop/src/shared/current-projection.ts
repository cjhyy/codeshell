// Consecutive commits can invalidate more than one Host snapshot. Only
// repeat reads or idempotent writes while the original binding is current.
export async function withCurrentProjection<T>(
  verify: () => void,
  request: () => Promise<T>,
  additionalTransientCodes: readonly number[] = [],
): Promise<T> {
  const delays = [0, 50, 100];
  for (let attempt = 0; ; attempt++) {
    verify();
    try {
      return await request();
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        !(error instanceof Error) ||
        !("code" in error) ||
        typeof error.code !== "number" ||
        (error.code !== -32012 && !additionalTransientCodes.includes(error.code))
      )
        throw error;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
