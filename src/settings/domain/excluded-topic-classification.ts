import { z } from "zod";

import {
  EXCLUDED_TOPIC_RELATIONS,
  EXCLUDED_TOPIC_TAXONOMY,
  normalizeExcludedTopicCodes,
} from "./excluded-topics.js";

/**
 * What a model is asked, and what it must answer, when it judges an article
 * against the excluded topics. Research and the check before publishing share
 * it. It equals the same part of the frozen `src/excluded-topic-policy.js`.
 */
export const EXCLUDED_TOPIC_POLICY_PROMPT_VERSION = "excluded-topics-v1";

export const ExcludedTopicClassification = z.object({
  assessments: z
    .array(z.object({ topicCode: z.string().min(1), relation: z.enum(EXCLUDED_TOPIC_RELATIONS) }))
    .min(1),
});

export const EXCLUDED_TOPIC_CLASSIFICATION_JSON_SCHEMA = {
  type: "object",
  properties: {
    assessments: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          topicCode: { type: "string" },
          relation: { type: "string", enum: EXCLUDED_TOPIC_RELATIONS },
        },
        required: ["topicCode", "relation"],
        additionalProperties: false,
      },
    },
  },
  required: ["assessments"],
  additionalProperties: false,
};

export function excludedTopicDefinitions(
  topicCodes: readonly string[],
): Array<{ code: string; description: string }> {
  return normalizeExcludedTopicCodes([...topicCodes]).map((code) => ({
    code,
    description: EXCLUDED_TOPIC_TAXONOMY[code].description,
  }));
}
