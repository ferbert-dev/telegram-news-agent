import { z } from "zod";

/** One statement of the article, and the source it is taken from. */
const Claim = z.object({
  text: z.string().min(1),
  sourceUrl: z.string().url(),
});

const TopicTagAssignment = z
  .object({
    code: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/),
    confidence: z.number().min(0).max(1),
  })
  .strict();

/**
 * What a finished draft may hold.
 *
 * The typed twin of `TelegramDraft` in the frozen `src/draft-contract.js`.
 */
export const TelegramDraft = z.object({
  headline: z.string().min(1).max(120),
  telegramText: z.string().min(1).max(4096),
  claims: z.array(Claim).min(1).max(12),
  sourceUrls: z.array(z.string().url()).min(1).max(6),
  caveat: z.string().min(1).max(500),
  topicTags: z.array(TopicTagAssignment).max(3),
});

export type TelegramDraft = z.infer<typeof TelegramDraft>;
