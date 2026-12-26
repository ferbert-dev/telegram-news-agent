import { z } from "zod";

// What a provider's web search has to answer with: articles, feeds, or one fact.

const DirectArticleUrl = z
  .string()
  .min(1)
  .refine((value) => URL.canParse(value), "Invalid article URL");

export const NewsDiscovery = z.object({
  items: z
    .array(
      z.object({
        title: z.string().min(1),
        // OpenAI Structured Outputs does not accept JSON Schema's `uri`
        // format, so keep URL validation in Zod after the response is parsed.
        url: DirectArticleUrl,
        summary: z.string().min(1),
        publishedAt: z.string().nullable().optional(),
        author: z.string().nullable().optional(),
      }),
    )
    .max(10),
});

export const NEWS_DISCOVERY_JSON_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          url: { type: "string" },
          summary: { type: "string" },
          publishedAt: { type: "string" },
          author: { type: "string" },
        },
        required: ["title", "url", "summary"],
      },
    },
  },
  required: ["items"],
};

const httpUrl = (message: string) =>
  z
    .string()
    .min(1)
    .refine(
      (value) => URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol),
      message,
    );
const HttpUrl = httpUrl("Invalid HTTP URL");

export const FeedDiscovery = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(2).max(160),
        feedUrl: HttpUrl,
        homepageUrl: HttpUrl.nullable().optional(),
      }),
    )
    .max(8),
});

export const FEED_DISCOVERY_JSON_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          feedUrl: { type: "string" },
          homepageUrl: { type: ["string", "null"] },
        },
        required: ["name", "feedUrl", "homepageUrl"],
      },
    },
  },
  required: ["items"],
};

export const FactSearchEvidence = z
  .object({
    fact: z
      .object({
        claim: z.string().min(1).max(500),
        sourceUrl: httpUrl("Invalid HTTP evidence URL"),
        sourceTitle: z.string().min(1).max(300),
        sourceKind: z.enum([
          "official",
          "government",
          "academic",
          "reputable_news",
        ]),
        evidenceText: z.string().min(1).max(500),
      })
      .strict()
      .nullable(),
  })
  .strict();

function normalizedHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/$/, "");
  return url.href;
}

/** Keeps a found fact only when its address is among the pages the search really returned. */
export function groundedFactEvidence(
  value: unknown,
  sourceUrls: readonly unknown[],
): z.infer<typeof FactSearchEvidence> {
  const parsed = FactSearchEvidence.safeParse(value);
  if (!parsed.success || !parsed.data.fact) return { fact: null };
  const allowed = new Set(
    sourceUrls.map(normalizedHttpUrl).filter((url) => url !== null),
  );
  const factUrl = normalizedHttpUrl(parsed.data.fact.sourceUrl);
  return factUrl && allowed.has(factUrl) ? parsed.data : { fact: null };
}
