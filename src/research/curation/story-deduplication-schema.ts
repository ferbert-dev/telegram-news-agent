import { z } from "zod";

/**
 * What the model must return when it compares a candidate with stories already
 * published. Typed twin of the schemas in the frozen
 * `src/story-deduplication.js`; the rest of that module lives in
 * `evidence-curation.engine.ts`.
 *
 * Two forms because providers take different ones: OpenAI and OpenRouter build
 * their response format from the zod schema, Gemini takes the JSON schema.
 */
export const SemanticStoryDecision = z.object({
  relation: z.enum(["same_story", "meaningful_update", "distinct"]),
  matchedPublishedArticleId: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1).max(280),
});

export const SEMANTIC_STORY_DECISION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    relation: {
      type: "string",
      enum: ["same_story", "meaningful_update", "distinct"],
    },
    matchedPublishedArticleId: { type: ["string", "null"] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    reason: { type: "string", minLength: 1, maxLength: 280 },
  },
  required: ["relation", "matchedPublishedArticleId", "confidence", "reason"],
};
