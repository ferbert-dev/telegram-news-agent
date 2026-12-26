import { ZodError } from "zod";

/** Why a draft was refused, in a form that may be logged: codes and counts, never text. */
export type DraftRefusal = {
  reason: string;
  /** Words or sentences counted, when the rule is a limit on them. */
  measured: number | null;
};

const REASONS = [
  "claim_source_unsupported",
  "listed_source_unsupported",
  "headline_missing",
  "headline_not_a_claim",
  "too_few_words",
  "too_many_words",
  "too_many_sentences",
] as const;

export type DraftRuleCode = (typeof REASONS)[number];

/** The error of a broken draft rule. The message may quote a link, the code never does. */
export function draftRuleError(code: DraftRuleCode, message: string, measured?: number): Error {
  return Object.assign(new Error(message), { code, measured });
}

const MAX_SCHEMA_ISSUES = 3;

/** `schema:claims.sourceUrl:invalid_format`: field names of our own schema and Zod's codes. */
function schemaReason(error: ZodError): string {
  const issues = error.issues.map(({ path, code }) => {
    const field = path.filter((part) => typeof part === "string").join(".");
    return `${field || "answer"}:${code}`;
  });
  return `schema:${[...new Set(issues)].slice(0, MAX_SCHEMA_ISSUES).join(",")}`;
}

export function draftRefusal(error: unknown): DraftRefusal {
  if (error instanceof ZodError) return { reason: schemaReason(error), measured: null };
  const { code, measured, message } = (error ?? {}) as Record<string, unknown>;
  if (REASONS.includes(code as DraftRuleCode)) {
    return { reason: code as string, measured: typeof measured === "number" ? measured : null };
  }
  // Thrown by the Telegram client, whose errors carry no code.
  if (typeof message === "string" && message.startsWith("Message exceeds Telegram's ")) {
    return { reason: "message_too_long", measured: null };
  }
  return { reason: "other", measured: null };
}
