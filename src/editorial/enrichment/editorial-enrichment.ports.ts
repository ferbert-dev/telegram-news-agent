import type { EditorialEnrichmentPorts } from "./editorial-enrichment.contracts.js";
import { measureEditorialSimilarity } from "./editorial-similarity.js";
import { validateGroundedDraft } from "./grounded-draft.js";

/** What production gives the editorial pass. */
export const EDITORIAL_ENRICHMENT_PORTS: EditorialEnrichmentPorts = {
  validateDraft: validateGroundedDraft,
  measureSimilarity: measureEditorialSimilarity,
};
