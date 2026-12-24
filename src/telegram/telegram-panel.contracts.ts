import type { NewsSettingsRow } from "../settings/settings.contracts.js";
import type { DailyUsageDashboard } from "../usage/usage-persistence.contracts.js";

export const TELEGRAM_PANEL_PAGES = [
  "home",
  "search",
  "posts",
  "draft",
  "errors",
  "settings",
  "frequency",
  "topics",
  "language",
  "approval",
  "war",
  "costs",
  "release",
  "pause",
] as const;
export type TelegramPanelPage = (typeof TELEGRAM_PANEL_PAGES)[number];

export type TelegramPanelInterval = 60 | 180 | 360 | 720 | 1440;

/**
 * Settings actions carry the wanted state, not "toggle", and the settings
 * version the button was drawn from, so a stale or repeated tap cannot flip a
 * setting back.
 */
export type TelegramPanelAction =
  | { kind: "view"; page: TelegramPanelPage }
  | { kind: "search" }
  | { kind: "review"; decision: "publish" | "reject"; sessionId: string }
  | { kind: "interval"; minutes: TelegramPanelInterval | null; version: number }
  | { kind: "topic"; code: string; selected: boolean; version: number }
  | { kind: "language"; code: string; version: number }
  | { kind: "approval"; policy: "manual" | "automatic"; version: number }
  | { kind: "quiet"; enabled: boolean; version: number }
  | { kind: "war"; excluded: boolean; version: number };

export type TelegramPanelCallbackPayload = {
  callbackId: string;
  messageId: number;
  action: TelegramPanelAction;
};

export type TelegramPanelPendingReview = {
  sessionId: string;
  previewMessageId: number;
  body: string;
  /** Every draft this chat can still decide, this one included. */
  waiting: number;
};

export type TelegramPanelPost = {
  messageId: number;
  publishedAt: string;
  text: string;
};

export type TelegramPanelEvent = {
  kind: "error" | "dispute";
  source: string;
  code: string;
  occurrences: number;
  lastSeenAt: string;
  issueNumber: number | null;
  resolved: boolean;
};

/** Read-only queries behind the panel. Every change goes through a use case. */
export interface TelegramPanelPersistence {
  /** The newest draft that this chat can still decide. */
  findPendingReview(
    channelId: string,
    chatId: number,
  ): Promise<TelegramPanelPendingReview | null>;
  /** The chat message a review session is bound to, whatever its state. */
  findReviewMessageId(sessionId: string, chatId: number): Promise<number | null>;
  listRecentPosts(channelId: string, limit: number): Promise<TelegramPanelPost[]>;
  /** Unresolved events first, then those resolved but seen since `since`. */
  listEvents(
    since: Date,
    limit: number,
  ): Promise<{ events: TelegramPanelEvent[]; total: number }>;
  countUnresolvedEvents(): Promise<number>;
  findDraftStatus(draftId: string): Promise<string | null>;
}

export type TelegramPanelRelease = {
  version: string;
  startedAt: Date;
  notes: string | null;
};

export interface TelegramPanelReleaseGateway {
  read(): Promise<TelegramPanelRelease>;
}

/** `null` for a part that could not be read, so the panel still opens. */
export type TelegramPanelView = {
  notice?: string;
  now: Date;
  channelId: string;
  settings: NewsSettingsRow;
} & (
  | {
      page: "home";
      review: TelegramPanelPendingReview | null;
      lastPost: TelegramPanelPost | null;
      unresolvedEvents: number | null;
      usage: DailyUsageDashboard | null;
      version: string;
    }
  | { page: "search"; state: "ask" | "queued" | "already_running" }
  | {
      page: "posts";
      review: TelegramPanelPendingReview | null;
      posts: TelegramPanelPost[];
    }
  | { page: "draft"; review: TelegramPanelPendingReview }
  | { page: "errors"; events: TelegramPanelEvent[]; total: number }
  | { page: "costs"; usage: DailyUsageDashboard }
  | { page: "release"; release: TelegramPanelRelease }
  | {
      page:
        | "settings"
        | "frequency"
        | "topics"
        | "language"
        | "approval"
        | "war"
        | "pause";
    }
);

export interface TelegramPanelPresentationGateway {
  /** Sends a new panel, or redraws the message the button belongs to. */
  show(input: {
    chatId: number;
    messageId?: number;
    view: TelegramPanelView;
    signal?: AbortSignal;
  }): Promise<void>;
  /** Best effort: a button's answer expires, and the panel itself says it all. */
  answer(input: {
    callbackId: string;
    text?: string;
    signal?: AbortSignal;
  }): Promise<void>;
}
