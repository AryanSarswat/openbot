import type { PartialTranslation } from "../../../message";
import type { messages as source } from "../../en/error/runner";

export const messages = {} as const satisfies PartialTranslation<typeof source>;
