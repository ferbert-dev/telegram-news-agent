import { z } from "zod";

/**
 * What the model must return when it ranks candidates. Typed twin of the
 * schemas in the frozen `src/news-curation.js`; the rest of that module lives
 * in `evidence-curation.engine.ts`.
 *
 * Two forms because providers take different ones: OpenAI and OpenRouter build
 * their response format from the zod schema, Gemini takes the JSON schema.
 */
export const NewsCandidateCuration = z.object({
  rankedCandidateIds: z.array(z.string().min(1)).min(1).max(12),
});

export const NEWS_CANDIDATE_CURATION_JSON_SCHEMA = {
  type: "object",
  properties: {
    rankedCandidateIds: {
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: { type: "string" },
    },
  },
  required: ["rankedCandidateIds"],
};
