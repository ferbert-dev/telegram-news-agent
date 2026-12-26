import { draftRefusal, type DraftRefusal } from "../editorial/draft-refusal.js";

/** Articles one run may draft. Each one costs a search and several AI calls. */
export const MAX_DRAFTED_ARTICLES = 3;

/** The part of the research gateway that keeps an article out of later searches. */
export type SetAsideArticlePort<Article> = {
  setAsideArticle(article: Article, refusal: DraftRefusal): Promise<void>;
};

/**
 * What a run does when the draft rules refused both answers for an article: it
 * sets the article aside and searches the same window again, which then gives
 * the next ranked one. Before, one such article ended the run, and the next
 * runs picked it again.
 */
export class RefusedArticles<Article> {
  private count = 0;
  private last: unknown;
  private searchAgain = false;

  constructor(
    private readonly research: SetAsideArticlePort<Article>,
    /** Throws when the run was cancelled or lost its lease while it drafted. */
    private readonly assertMayGoOn: () => void | Promise<void>,
  ) {}

  /** Gives every tier once, and the same one again after a refused article. */
  *over<Tier>(tiers: readonly Tier[]): Generator<Tier> {
    for (const tier of tiers) {
      do {
        this.searchAgain = false;
        yield tier;
      } while (this.searchAgain);
    }
  }

  /** The draft, or null when it was refused and another article may be tried. */
  async draft<Draft>(article: Article, generate: () => Promise<Draft>): Promise<Draft | null> {
    try {
      return await generate();
    } catch (error) {
      const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
      if (code !== "draft_validation_failed") throw error;
      const refusal = draftRefusal(cause);
      // Not a known rule, so perhaps our own defect: that must not cost articles.
      if (refusal.reason === "other") throw error;
      // Another run may own the article by now.
      await this.assertMayGoOn();
      await this.research.setAsideArticle(article, refusal);
      this.count += 1;
      if (this.count >= MAX_DRAFTED_ARTICLES) throw error;
      this.last = error;
      this.searchAgain = true;
      return null;
    }
  }

  /** News was found and refused: that is a failure to report, not a day without news. */
  assertNone(): void {
    if (this.count) throw this.last;
  }
}
