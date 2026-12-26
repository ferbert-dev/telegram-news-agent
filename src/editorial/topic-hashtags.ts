/**
 * The topics of an article and the hashtag line under a post. Ported from
 * `src/article-tags.js`.
 *
 * The draft gateway finds the line under a baseline draft again by rendering
 * it, so the same topics must always give the same line.
 */
type Hashtags = Readonly<Record<string, string>>;
type CatalogEntry = Readonly<{
  code: string;
  label: string;
  description: string | null;
  hashtags: Hashtags;
}>;
type Assignment = Readonly<{ code: string; confidence: number }>;
type Tagging = Readonly<{
  state: "off" | "collect" | "enabled";
  catalog: readonly CatalogEntry[];
}>;

/** Tagging as stored: the state and the catalog are checked here, not trusted. */
export type TopicTaggingInput = { state?: unknown; catalog?: unknown } | null | undefined;

export type TopicHashtagOptions = {
  languageCode?: string;
  confidenceThreshold?: number;
};

const SAFE_TAG_CODE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const SAFE_HASHTAG = /^#[\p{L}\p{N}_]+$/u;
const HASHTAG_LANGUAGE = /^(?:default|en|uk|de)$/;
const MAX_TOPIC_TAGS = 3;

/** Less certain topics are stored for evaluation, but readers do not see them. */
const PUBLIC_CONFIDENCE_THRESHOLD = 0.6;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizedText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new Error(`${name} must be text`);
  }
  const normalized = value.normalize("NFKC").trim();
  if (!normalized || normalized.length > maxLength || /[\r\n]/.test(normalized)) {
    throw new Error(`${name} must contain 1-${maxLength} characters on one line`);
  }
  return normalized;
}

function normalizedCode(value: unknown): string {
  const code = normalizedText(value, "Topic tag code", 64);
  if (!SAFE_TAG_CODE.test(code)) {
    throw new Error("Topic tag code must be a safe lowercase slug");
  }
  return code;
}

function normalizedHashtag(value: unknown, name = "Topic hashtag"): string {
  const hashtag = normalizedText(value, name, 64);
  if (!SAFE_HASHTAG.test(hashtag)) {
    throw new Error(`${name} must start with # and contain only letters, numbers, or underscores`);
  }
  return hashtag;
}

function normalizedHashtags(value: unknown): Hashtags {
  if (typeof value === "string") {
    return { default: normalizedHashtag(value) };
  }
  if (!isRecord(value)) {
    throw new Error("Topic hashtag must be text or a localized hashtag map");
  }
  const entries = Object.entries(value);
  if (!entries.length) {
    throw new Error("Localized topic hashtag map must not be empty");
  }
  return Object.fromEntries(
    entries.map(([languageCode, hashtag]) => {
      if (!HASHTAG_LANGUAGE.test(languageCode)) {
        throw new Error(`Unsupported topic hashtag language: ${languageCode}`);
      }
      return [languageCode, normalizedHashtag(hashtag, `Topic hashtag (${languageCode})`)];
    }),
  );
}

function normalizedCatalog(catalog: unknown): CatalogEntry[] {
  if (!Array.isArray(catalog)) {
    throw new Error("Article tag catalog must be an array");
  }
  const seenCodes = new Set<string>();
  const normalized: CatalogEntry[] = [];
  for (const entry of catalog as unknown[]) {
    if (!isRecord(entry)) {
      throw new Error("Article tag catalog entries must be objects");
    }
    if (entry.enabled === false) continue;
    const code = normalizedCode(entry.code);
    if (seenCodes.has(code)) {
      throw new Error(`Duplicate article tag code: ${code}`);
    }
    seenCodes.add(code);
    const label = normalizedText(entry.label, "Topic tag label", 120);
    const description =
      entry.description == null
        ? null
        : normalizedText(entry.description, "Topic tag description", 500);
    normalized.push({
      code,
      label,
      description,
      hashtags: normalizedHashtags(entry.hashtags ?? entry.hashtag),
    });
  }
  return normalized;
}

/** The checked state and catalog, without switched-off topics. Throws on a bad catalog. */
export function normalizeArticleTagging(tagging: TopicTaggingInput): Tagging {
  const state = String(tagging?.state ?? "off").trim().toLowerCase();
  if (state === "off") return { state, catalog: [] };
  if (state !== "collect" && state !== "enabled") {
    throw new Error("Article tagging state must be off, collect, or enabled");
  }
  return { state, catalog: normalizedCatalog(tagging?.catalog ?? []) };
}

function normalizedAssignments(assignments: unknown, tagging: Tagging): Assignment[] {
  if (tagging.state === "off") return [];
  if (!Array.isArray(assignments)) {
    throw new Error("Topic tag assignments must be an array");
  }
  if (assignments.length > MAX_TOPIC_TAGS) {
    throw new Error("At most three topic tags may be assigned");
  }
  const catalogCodes = new Set(tagging.catalog.map(({ code }) => code));
  const seenCodes = new Set<string>();
  return (assignments as unknown[]).map((assignment) => {
    if (!isRecord(assignment)) {
      throw new Error("Topic tag assignments must be objects");
    }
    const code = normalizedCode(assignment.code);
    if (!catalogCodes.has(code)) {
      throw new Error(`Topic tag is not in the enabled catalog: ${code}`);
    }
    if (seenCodes.has(code)) {
      throw new Error(`Duplicate topic tag assignment: ${code}`);
    }
    seenCodes.add(code);
    const { confidence } = assignment;
    if (
      typeof confidence !== "number" ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    ) {
      throw new Error("Topic tag confidence must be between 0 and 1");
    }
    return { code, confidence };
  });
}

/** The topics a model chose, or an error when one is not in the catalog. */
export function validateTopicTagAssignments(
  assignments: unknown,
  tagging: TopicTaggingInput,
): Assignment[] {
  return normalizedAssignments(assignments, normalizeArticleTagging(tagging));
}

function hashtagFor(hashtags: Hashtags, languageCode: string): string {
  // The catalog check refuses an empty map, so there is always a first value.
  return (
    hashtags[languageCode] ??
    hashtags.default ??
    hashtags.en ??
    (Object.values(hashtags)[0] as string)
  );
}

/** The hashtag line: most certain topic first, then catalog order. Empty when there is none. */
export function renderTopicHashtags(
  assignments: unknown,
  tagging: TopicTaggingInput,
  {
    languageCode = "en",
    confidenceThreshold = PUBLIC_CONFIDENCE_THRESHOLD,
  }: TopicHashtagOptions = {},
): string {
  if (
    !Number.isFinite(confidenceThreshold) ||
    confidenceThreshold < 0 ||
    confidenceThreshold > 1
  ) {
    throw new Error("Topic hashtag confidence threshold must be between 0 and 1");
  }
  const { state, catalog } = normalizeArticleTagging(tagging);
  const validated = normalizedAssignments(assignments, { state, catalog });
  if (state !== "enabled") return "";

  const confidenceByCode = new Map(
    validated.map(({ code, confidence }) => [code, confidence] as const),
  );
  const ranked = catalog
    .map(({ code, hashtags }) => ({ hashtags, confidence: confidenceByCode.get(code) ?? -1 }))
    .filter(({ confidence }) => confidence >= confidenceThreshold)
    // Stable, so equally certain topics stay in catalog order.
    .sort((left, right) => right.confidence - left.confidence);

  const hashtagsByIdentity = new Map<string, string>();
  for (const { hashtags } of ranked) {
    const hashtag = hashtagFor(hashtags, languageCode);
    const identity = hashtag.normalize("NFKC").toLocaleLowerCase();
    if (!hashtagsByIdentity.has(identity)) hashtagsByIdentity.set(identity, hashtag);
  }
  return [...hashtagsByIdentity.values()].join(" ");
}

/** Puts the hashtag line last, once: text that already ends with it is returned as it is. */
export function appendTopicHashtags(
  text: string,
  assignments: unknown,
  tagging: TopicTaggingInput,
  options: TopicHashtagOptions = {},
): string {
  if (typeof text !== "string") {
    throw new Error("Telegram draft text must be text");
  }
  const hashtagLine = renderTopicHashtags(assignments, tagging, options);
  if (!hashtagLine) return text;
  const normalized = text.trimEnd();
  if (normalized === hashtagLine || normalized.endsWith(`\n\n${hashtagLine}`)) {
    return text;
  }
  return `${normalized}\n\n${hashtagLine}`;
}
