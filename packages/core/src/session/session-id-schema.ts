import { z } from "zod";

/** Wire identifiers for addressed Sessions, including workflow members. */
export const sessionIdSchema = () =>
  z.string().regex(/^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/);
