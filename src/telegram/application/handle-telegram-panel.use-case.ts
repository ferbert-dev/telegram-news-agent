import { Inject, Injectable } from "@nestjs/common";

import { SettingsService } from "../../settings/application/settings.service.js";
import {
  LANGUAGE_OPTIONS,
  TOPIC_PRESETS,
} from "../../settings/domain/news-settings.js";
import type {
  NewsSettingsRow,
  UpdateNewsSettingsInput,
} from "../../settings/settings.contracts.js";
import { GetDailyUsageDashboardQuery } from "../../usage/application/get-daily-usage-dashboard.query.js";
import { UsageDashboardService } from "../../usage/application/usage-dashboard.service.js";
import type {
  TelegramControlClock,
  TelegramControlOutcome,
  TelegramControlRequest,
  TelegramNewsApplicationPort,
  TelegramReviewDecisionApplicationPort,
} from "../telegram-application.contracts.js";
import { TelegramControlError } from "../telegram-application.contracts.js";
import {
  TELEGRAM_CONTROL_CLOCK,
  TELEGRAM_PANEL_PRESENTATION,
  TELEGRAM_PANEL_RELEASE,
} from "../telegram-application.tokens.js";
import type {
  TelegramPanelAction,
  TelegramPanelCallbackPayload,
  TelegramPanelPage,
  TelegramPanelPersistence,
  TelegramPanelPresentationGateway,
  TelegramPanelReleaseGateway,
  TelegramPanelView,
} from "../telegram-panel.contracts.js";
import { TELEGRAM_PANEL_PERSISTENCE } from "../telegram-persistence.tokens.js";
import { DecideTelegramReviewUseCase } from "./decide-telegram-review.use-case.js";
import { RunTelegramNewsUseCase } from "./run-telegram-news.use-case.js";

const TIME_ZONE = "Europe/Madrid";
const RECENT_POSTS = 5;
const RECENT_EVENTS = 6;
const EVENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TOPICS = 12;
const WAR = "war_conflict";
/** A started search works with the settings it was started with. */
const RUNNING = "Уже начатый поиск закончится по старым настройкам.";

type SettingsAction = Extract<TelegramPanelAction, { version: number }>;
type SettingsChange = Partial<
  Pick<
    UpdateNewsSettingsInput,
    | "scheduleIntervalMinutes"
    | "languageCode"
    | "topicCodes"
    | "approvalPolicy"
    | "quietHoursEnabled"
  >
>;

/** The owner's panel: one message in the private chat, redrawn on every tap. */
@Injectable()
export class HandleTelegramPanelUseCase {
  constructor(
    @Inject(SettingsService)
    private readonly settings: SettingsService,
    @Inject(UsageDashboardService)
    private readonly usage: UsageDashboardService,
    @Inject(TELEGRAM_PANEL_PERSISTENCE)
    private readonly panel: TelegramPanelPersistence,
    @Inject(RunTelegramNewsUseCase)
    private readonly news: TelegramNewsApplicationPort,
    @Inject(DecideTelegramReviewUseCase)
    private readonly review: TelegramReviewDecisionApplicationPort,
    @Inject(TELEGRAM_PANEL_PRESENTATION)
    private readonly presentation: TelegramPanelPresentationGateway,
    @Inject(TELEGRAM_PANEL_RELEASE)
    private readonly release: TelegramPanelReleaseGateway,
    @Inject(TELEGRAM_CONTROL_CLOCK)
    private readonly clock: TelegramControlClock,
  ) {}

  async execute(
    request: TelegramControlRequest,
    updateClaimToken: string,
    signal?: AbortSignal,
  ): Promise<TelegramControlOutcome> {
    signal?.throwIfAborted();
    if (request.route.kind !== "panel") {
      throw new TelegramControlError("malformed_command", "Expected panel route");
    }
    if (request.route.action === "open") {
      await this.show(request, undefined, "home", {}, signal);
      return { status: "panel_ready" };
    }

    const { callbackId, messageId, action } = request.route
      .payload as TelegramPanelCallbackPayload;
    if (action.kind === "view") {
      await this.presentation.answer({ callbackId, signal });
      await this.show(request, messageId, action.page, {}, signal);
    } else if (action.kind === "search") {
      await this.presentation.answer({ callbackId, signal });
      const outcome = await this.news.execute(
        { ...request, route: { kind: "news" } },
        updateClaimToken,
        signal,
      );
      await this.show(request, messageId, "search", {
        search: outcome.status === "already_running" ? "already_running" : "queued",
      }, signal);
    } else if (action.kind === "review") {
      await this.decide(request, callbackId, messageId, action, signal);
    } else {
      const { page, notice } = await this.change(request, action);
      await this.presentation.answer({ callbackId, text: notice, signal });
      await this.show(request, messageId, page, { notice }, signal);
    }
    return { status: "panel_updated", action: action.kind };
  }

  /**
   * The decision is made by the same use case as the buttons under the draft,
   * bound to that draft's own message, so only one of the two can win.
   */
  private async decide(
    request: TelegramControlRequest,
    callbackId: string,
    messageId: number,
    action: Extract<TelegramPanelAction, { kind: "review" }>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.presentation.answer({
      callbackId,
      text: action.decision === "publish" ? "Публикую…" : "Отклоняю…",
      signal,
    });
    const previewMessageId = await this.panel.findReviewMessageId(
      action.sessionId,
      request.chatId,
    );
    let notice = "Этот черновик уже недоступен. Ничего не изменилось.";
    let failure: unknown;
    if (previewMessageId !== null) {
      try {
        const outcome = await this.review.execute(
          {
            ...request,
            route: {
              kind: "review",
              action: action.decision,
              sessionId: action.sessionId,
              messageId: previewMessageId,
              callbackId,
            },
          },
          signal,
        );
        notice =
          outcome.status === "published"
            ? "✅ Пост опубликован в канале."
            : outcome.status === "blocked_by_policy"
              ? "Пост не вышел: его тема у вас в запрещённых."
              : outcome.status === "already_decided" && outcome.decision === "publish"
                ? "Для этого поста уже выбрана публикация, отклонить его нельзя."
                : "Черновик отклонён. В канал ничего не ушло.";
      } catch (error) {
        const code = error instanceof TelegramControlError ? error.code : null;
        if (code === "publication_unresolved") {
          notice =
            "⚠️ Telegram не подтвердил публикацию. Проверьте канал. Второй раз бот этот пост сам не отправит.";
          failure = error;
        } else if (code !== "invalid_review_session") {
          // No promise of a retry: this may be the last one, or a post that
          // did go out. A retry that works replaces this text.
          notice =
            action.decision === "publish"
              ? "⚠️ Публикация не подтверждена. Проверьте канал через минуту. Если поста там нет, напишите Claude."
              : "⚠️ Не удалось подтвердить, что решение сохранено. Откройте «Посты» и проверьте.";
          failure = error;
        }
      }
    }
    const redraw = this.show(request, messageId, "posts", { notice }, signal);
    if (!failure) return redraw;
    // The failure decides what happens to this update, so a redraw that fails
    // as well must not take its place.
    await redraw.catch(() => undefined);
    throw failure;
  }

  private async change(
    request: TelegramControlRequest,
    action: SettingsAction,
  ): Promise<{ page: TelegramPanelPage; notice: string }> {
    const current = await this.currentSettings(request);
    const page = pageAfter(action);
    // A repeated tap, or the redelivery of one whose redraw failed.
    if (holds(action, current)) return { page, notice: savedNotice(action) };

    if (
      action.kind === "interval" &&
      current.last_run_status === "publication_unresolved" &&
      current.schedule_draft_id
    ) {
      // As in /settings: restarting would clear the record of a post that
      // nobody has checked yet.
      const status = await this.panel.findDraftStatus(current.schedule_draft_id);
      if (action.minutes !== null && status !== "approved" && status !== "published") {
        return {
          page,
          notice:
            "Сначала нужно выяснить, вышел ли последний пост. Пока бот остаётся на паузе.",
        };
      }
    }
    if (action.kind === "topic") {
      const custom = current.custom_topics.length;
      const others = current.topic_codes.filter((code) => code !== action.code);
      if (!action.selected && others.length + custom === 0) {
        return { page, notice: "Нужна хотя бы одна тема." };
      }
      if (action.selected && others.length + custom >= MAX_TOPICS) {
        return { page, notice: "Можно выбрать не больше 12 тем. Сначала уберите одну." };
      }
    }

    const updated =
      action.kind === "war"
        ? await this.settings.updateNewsExcludedTopics({
            channelId: request.channelId,
            excludedTopicCodes: [
              ...current.excluded_topic_codes.filter((code) => code !== WAR),
              ...(action.excluded ? [WAR] : []),
            ],
            updatedBy: request.actorId,
            expectedVersion: action.version,
          })
        : await this.settings.updateNewsSettings({
            channelId: request.channelId,
            // As in /settings: the chat that changes the settings gets the news.
            reviewChatId: request.chatId,
            scheduleIntervalMinutes:
              current.schedule_interval_minutes as UpdateNewsSettingsInput["scheduleIntervalMinutes"],
            languageCode: current.language_code,
            topicCodes: current.topic_codes,
            customTopics: current.custom_topics,
            approvalPolicy: current.approval_policy,
            quietHoursEnabled: current.quiet_hours_enabled,
            updatedBy: request.actorId,
            expectedVersion: action.version,
            ...settingsChange(action, current),
          });
    return updated
      ? { page, notice: savedNotice(action) }
      : {
          page,
          notice: "Настройки уже изменились, показываю новые. Нажмите ещё раз, если нужно.",
        };
  }

  private async currentSettings(
    request: TelegramControlRequest,
  ): Promise<NewsSettingsRow> {
    // Creating also moves the news to this chat, and looking must not do that.
    const settings =
      (await this.settings.getNewsSettings(request.channelId)) ??
      (await this.settings.getOrCreateNewsSettings({
        channelId: request.channelId,
        reviewChatId: request.chatId,
        updatedBy: request.actorId,
      }));
    if (!settings) throw new Error("News settings are unavailable");
    return settings;
  }

  private async show(
    request: TelegramControlRequest,
    messageId: number | undefined,
    page: TelegramPanelPage,
    extra: { notice?: string; search?: "queued" | "already_running" },
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const view = await this.view(request, page, extra);
    signal?.throwIfAborted();
    await this.presentation.show({
      chatId: request.chatId,
      ...(messageId === undefined ? {} : { messageId }),
      view,
      signal,
    });
  }

  private async view(
    request: TelegramControlRequest,
    page: TelegramPanelPage,
    extra: { notice?: string; search?: "queued" | "already_running" },
  ): Promise<TelegramPanelView> {
    const { channelId, chatId } = request;
    const now = this.clock.now();
    const base = {
      ...(extra.notice ? { notice: extra.notice } : {}),
      now,
      channelId,
      settings: await this.currentSettings(request),
    };
    const usage = () =>
      this.usage.execute(
        new GetDailyUsageDashboardQuery({
          channelId,
          now: now.toISOString(),
          timeZone: TIME_ZONE,
        }),
      );

    switch (page) {
      case "home":
        return {
          ...base,
          page,
          review: await this.panel.findPendingReview(channelId, chatId),
          lastPost: (await this.panel.listRecentPosts(channelId, 1))[0] ?? null,
          // The panel is where the owner looks when something is wrong, so a
          // broken journal or ledger must not keep it from opening.
          unresolvedEvents: await this.panel.countUnresolvedEvents().catch(() => null),
          usage: await usage().catch(() => null),
          version: (await this.release.read()).version,
        };
      case "search":
        return { ...base, page, state: extra.search ?? "ask" };
      case "posts":
        return this.postsView(base, channelId, chatId);
      case "draft": {
        const review = await this.panel.findPendingReview(channelId, chatId);
        return review
          ? { ...base, page, review }
          : this.postsView(
              { ...base, notice: "Черновиков, которые ждут решения, больше нет." },
              channelId,
              chatId,
            );
      }
      case "errors":
        return {
          ...base,
          page,
          ...(await this.panel.listEvents(
            new Date(now.valueOf() - EVENT_WINDOW_MS),
            RECENT_EVENTS,
          )),
        };
      case "costs":
        return { ...base, page, usage: await usage() };
      case "release":
        return { ...base, page, release: await this.release.read() };
      default:
        return { ...base, page };
    }
  }

  private async postsView(
    base: Pick<TelegramPanelView, "notice" | "now" | "channelId" | "settings">,
    channelId: string,
    chatId: number,
  ): Promise<TelegramPanelView> {
    return {
      ...base,
      page: "posts",
      review: await this.panel.findPendingReview(channelId, chatId),
      posts: await this.panel.listRecentPosts(channelId, RECENT_POSTS),
    };
  }
}

function holds(action: SettingsAction, current: NewsSettingsRow): boolean {
  switch (action.kind) {
    case "interval":
      return current.schedule_interval_minutes === action.minutes;
    case "topic":
      return current.topic_codes.includes(action.code) === action.selected;
    case "language":
      return current.language_code === action.code;
    case "approval":
      return current.approval_policy === action.policy;
    case "quiet":
      return current.quiet_hours_enabled === action.enabled;
    case "war":
      return current.excluded_topic_codes.includes(WAR) === action.excluded;
  }
}

function pageAfter(action: SettingsAction): TelegramPanelPage {
  switch (action.kind) {
    case "interval":
      return action.minutes === null ? "home" : "frequency";
    case "topic":
      return "topics";
    case "language":
      return "language";
    case "approval":
      return "approval";
    case "quiet":
    case "war":
      return "settings";
  }
}

function settingsChange(
  action: Exclude<SettingsAction, { kind: "war" }>,
  current: NewsSettingsRow,
): SettingsChange {
  switch (action.kind) {
    case "interval":
      return { scheduleIntervalMinutes: action.minutes };
    case "topic": {
      if (!TOPIC_PRESETS[action.code]) {
        throw new TelegramControlError("malformed_callback", "Unknown topic");
      }
      const others = current.topic_codes.filter((code) => code !== action.code);
      return { topicCodes: action.selected ? [...others, action.code] : others };
    }
    case "language":
      if (!LANGUAGE_OPTIONS[action.code]) {
        throw new TelegramControlError("malformed_callback", "Unknown language");
      }
      return { languageCode: action.code };
    case "approval":
      return { approvalPolicy: action.policy };
    case "quiet":
      return { quietHoursEnabled: action.enabled };
  }
}

function savedNotice(action: SettingsAction): string {
  switch (action.kind) {
    case "interval":
      return action.minutes === null
        ? `Бот на паузе. Новых поисков по расписанию не будет. ${RUNNING}`
        : "✅ Сохранено. Бот ищет новости по расписанию.";
    case "language":
      return "✅ Сохранено. Следующий пост выйдет на этом языке.";
    case "approval":
      return action.policy === "automatic"
        ? "Публикация сразу включена ⚠️ Посты выходят без вашей проверки."
        : `✅ Посты снова ждут вашей проверки. ${RUNNING}`;
    case "quiet":
      return action.enabled
        ? "✅ Ночью бот молчит."
        : "✅ Бот будет искать новости и ночью.";
    case "war":
      return action.excluded
        ? `✅ Новости о войне пропускаются. ${RUNNING}`
        : "✅ Новости о войне разрешены.";
    case "topic":
      return "✅ Сохранено.";
  }
}
