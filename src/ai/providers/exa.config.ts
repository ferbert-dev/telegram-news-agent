const EXA_SEARCH_TYPES: ReadonlySet<string> = new Set([
  "auto",
  "fast",
  "hybrid",
  "instant",
  "keyword",
  "neural",
]);

export type ExaConfig = {
  apiKey: string;
  searchType: string;
  model: string;
  dailySearchCap: number;
  maxResults: number;
};

function booleanSetting(value: string | undefined, name: string, defaultValue: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be true or false`);
}

function boundedInteger(
  value: string | undefined,
  { name, defaultValue, minimum, maximum }: { name: string; defaultValue: number; minimum: number; maximum: number },
): number {
  if (!value?.trim()) return defaultValue;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

/** The Exa settings, or nothing unless both the flag and the key are set. */
export function getExaConfig(env: NodeJS.ProcessEnv = process.env): ExaConfig | null {
  const enabled = booleanSetting(env.EXA_ENABLED, "EXA_ENABLED", false);
  const apiKey = env.EXA_API_KEY?.trim();
  if (!enabled || !apiKey) return null;

  const searchType = env.EXA_SEARCH_TYPE?.trim().toLowerCase() || "auto";
  if (!EXA_SEARCH_TYPES.has(searchType)) {
    throw new Error(
      "EXA_SEARCH_TYPE must be one of auto, fast, hybrid, instant, keyword, neural",
    );
  }

  return {
    apiKey,
    searchType,
    model: env.EXA_MODEL?.trim() || `exa-search:${searchType}`,
    dailySearchCap: boundedInteger(env.EXA_DAILY_SEARCH_CAP, {
      name: "EXA_DAILY_SEARCH_CAP",
      defaultValue: 20,
      minimum: 1,
      maximum: 1_000,
    }),
    maxResults: boundedInteger(env.EXA_MAX_RESULTS, {
      name: "EXA_MAX_RESULTS",
      defaultValue: 8,
      minimum: 1,
      maximum: 10,
    }),
  };
}
