import type {
  TelegramPanelAction,
  TelegramPanelEvent,
  TelegramPanelInterval,
  TelegramPanelPage,
  TelegramPanelPendingReview,
  TelegramPanelView,
} from "../telegram-panel.contracts.js";
import { encodePanelCallback } from "./telegram-panel.callback.js";

export type TelegramPanelButton =
  | { text: string; callback_data: string; style?: "primary" | "success" }
  | { text: string; url: string };
export type TelegramPanelMessage = {
  text: string;
  reply_markup: { inline_keyboard: TelegramPanelButton[][] };
};

const REPOSITORY_URL = "https://github.com/ferbert-dev/telegram-news-agent";
const TIME_ZONE = "Europe/Madrid";
const MESSAGE_LIMIT = 4096;
const TITLE_LIMIT = 120;
/** What fits in 64 bytes beside the "pnl:p:" prefix. */
const SESSION_ID_LIMIT = 58;
const WAR = "war_conflict";

const TOPICS: Readonly<Record<string, string>> = {
  ai: "ИИ",
  world: "Мир",
  science: "Наука",
  nature: "Природа",
  animals: "Животные",
  history: "История",
  culture: "Культура",
  technology: "Технологии",
  society: "Общество",
};
const LANGUAGES: Readonly<Record<string, string>> = {
  uk: "Украинский",
  en: "Английский",
  de: "Немецкий",
};
const INTERVALS: ReadonlyArray<[TelegramPanelInterval, string]> = [
  [60, "Каждый час"],
  [180, "Каждые 3 часа"],
  [360, "Каждые 6 часов"],
  [720, "Каждые 12 часов"],
  [1440, "Раз в сутки"],
];
/** Plain words for the codes the journal records most; others show as code. */
const ERRORS: Readonly<Record<string, string>> = {
  admin_delivery_failed: "Не удалось отправить вам сообщение",
  ai_providers_exhausted: "Ни один ИИ не ответил",
  authentication_failed: "Сервис не принял ключ доступа",
  draft_validation_failed: "Черновик не прошёл проверку",
  invalid_response: "ИИ ответил непонятно",
  invalid_schema: "ИИ ответил непонятно",
  model_refusal: "ИИ отказался отвечать",
  network_error: "Сбой связи",
  news_job_failed: "Поиск новости не удался",
  poll_failed: "Telegram не ответил боту",
  provider_failed: "Сбой у сервиса ИИ",
  provider_unavailable: "Сервис ИИ недоступен",
  publication_unresolved: "Telegram не подтвердил публикацию",
  quota_exhausted: "Закончился лимит у сервиса ИИ",
  rate_limited: "Сервис ИИ попросил подождать",
  research_evidence_unavailable: "Не удалось прочитать источники",
  research_failed: "Поиск новости не удался",
  review_delivery_failed: "Черновик не дошёл до вас",
  runtime_start_failed: "Бот не запустился с первого раза",
  scheduled_run_failed: "Запуск по расписанию не удался",
  schema_validation_failed: "ИИ ответил непонятно",
  story_deduplication_unavailable: "ИИ не смог проверить новости на повторы",
  excluded_topic_check_unavailable: "ИИ не смог проверить новости на исключённые темы",
  structured_output_missing: "ИИ ответил непонятно",
  timeout: "ИИ не ответил вовремя",
  upstream_unavailable: "Сервис ИИ недоступен",
};

function capped(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // Never end on half of a surrogate pair: Telegram rejects such a message.
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

function title(text: string): string {
  return capped(text.trim().split("\n", 1)[0]?.trim() ?? "", TITLE_LIMIT);
}

function dayKey(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(date);
}

function when(value: string | Date, now: Date): string {
  const date = new Date(value);
  const time = new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  // Calendar days, not 24-hour steps, which are off by one around a clock change.
  const days = Math.round(
    (Date.parse(dayKey(date)) - Date.parse(dayKey(now))) / 86_400_000,
  );
  const day =
    days === 0
      ? "сегодня"
      : days === -1
        ? "вчера"
        : days === 1
          ? "завтра"
          : new Intl.DateTimeFormat("ru-RU", {
              timeZone: TIME_ZONE,
              day: "numeric",
              month: "long",
            }).format(date);
  return `${day}, ${time}`;
}

function usd(value: number | string): string {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "неизвестно";
  return amount > 0 && amount < 0.01 ? "меньше $0.01" : `$${amount.toFixed(2)}`;
}

function times(count: number): string {
  const few = count % 10 >= 2 && count % 10 <= 4 && !(count % 100 >= 12 && count % 100 <= 14);
  return `${count} ${few ? "раза" : "раз"}`;
}

function lower(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function intervalLabel(minutes: number | null): string {
  return minutes === null
    ? "Пауза"
    : (INTERVALS.find(([value]) => value === minutes)?.[1] ?? `Каждые ${minutes} мин`);
}

function nextRun(view: TelegramPanelView): string {
  const { schedule_interval_minutes: interval, next_run_at: next } = view.settings;
  if (interval === null) return "нет, бот на паузе";
  if (!next) return "время ещё не назначено";
  return new Date(next) <= view.now ? "вот-вот начнётся" : when(next, view.now);
}

function postUrl(channelId: string, messageId: number): string | null {
  if (/^@\w+$/.test(channelId)) return `https://t.me/${channelId.slice(1)}/${messageId}`;
  const internal = /^-100(\d+)$/.exec(channelId)?.[1];
  return internal ? `https://t.me/c/${internal}/${messageId}` : null;
}

function tap(
  text: string,
  action: TelegramPanelAction,
  style?: "primary" | "success",
): TelegramPanelButton {
  return { text, callback_data: encodePanelCallback(action), ...(style ? { style } : {}) };
}

const open = (text: string, page: TelegramPanelPage) => tap(text, { kind: "view", page });
const back = (page: TelegramPanelPage) => [open("‹ Назад", page)];

function choice(text: string, selected: boolean, action: TelegramPanelAction): TelegramPanelButton {
  return selected ? tap(`✅ ${text}`, action, "primary") : tap(text, action);
}

function rowsOfTwo(buttons: TelegramPanelButton[]): TelegramPanelButton[][] {
  const rows: TelegramPanelButton[][] = [];
  for (let index = 0; index < buttons.length; index += 2) {
    rows.push(buttons.slice(index, index + 2));
  }
  return rows;
}

/** Empty for an id too long for a button; the draft's own buttons still work. */
function decisionRows(review: TelegramPanelPendingReview): TelegramPanelButton[][] {
  const { sessionId } = review;
  if (sessionId.length > SESSION_ID_LIMIT) return [];
  return [
    [
      tap("Опубликовать", { kind: "review", decision: "publish", sessionId }, "success"),
      tap("Отклонить", { kind: "review", decision: "reject", sessionId }),
    ],
  ];
}

function eventLines(event: TelegramPanelEvent, now: Date): string[] {
  const label =
    event.kind === "dispute"
      ? "Нужно решение по спорному вопросу"
      : (ERRORS[event.code] ?? "Неожиданная ошибка");
  return [
    `${event.resolved ? "🟢" : "🟡"} ${label} · ${times(event.occurrences)}`,
    `↳ последний раз ${when(event.lastSeenAt, now)}`,
    event.resolved
      ? "↳ исправлено"
      : event.issueNumber === null
        ? "↳ ещё не исправлено, задача скоро появится"
        : `↳ ещё не исправлено, задача #${event.issueNumber}`,
    `↳ ${event.source} · ${event.code}`,
  ];
}

type Page = { lines: string[]; rows: TelegramPanelButton[][] };

function renderPage(view: TelegramPanelView): Page {
  const { settings, now } = view;
  const { version } = settings;
  const automatic = settings.approval_policy === "automatic";
  const paused = settings.schedule_interval_minutes === null;
  const topicCount = settings.topic_codes.length + settings.custom_topics.length;

  switch (view.page) {
    case "home":
      return {
        lines: [
          "🤖 Панель управления",
          paused ? "⚪ Бот · на паузе, сам новости не ищет" : "🟢 Бот · работает",
          ...(settings.last_run_status === "publication_unresolved"
            ? ["🔴 Последний пост · Telegram не подтвердил публикацию, проверьте канал"]
            : []),
          "",
          `Последний пост: ${view.lastPost ? when(view.lastPost.publishedAt, now) : "ещё не было"}`,
          `Следующий поиск: ${nextRun(view)}`,
          `Публикация: ${automatic ? "сразу, без проверки ⚠️" : "после вашей проверки"}`,
          `Потрачено на ИИ сегодня: ${view.usage ? usd(view.usage.summary.estimated_cost_usd) : "нет данных"}`,
        ],
        rows: [
          [open("1 · Найти новость сейчас…", "search")],
          [open(`2 · Посты${view.review ? ` · ждут решения: ${view.review.waiting}` : ""}`, "posts")],
          [
            open(
              `3 · Ошибки · ${
                view.unresolvedEvents === null
                  ? "нет данных"
                  : view.unresolvedEvents === 0
                    ? "нет"
                    : `не исправлено: ${view.unresolvedEvents}`
              }`,
              "errors",
            ),
          ],
          [open("4 · Настройки", "settings")],
          [open("5 · Расходы за сегодня", "costs")],
          [open(`6 · Версия · ${view.version}`, "release")],
          [
            paused
              ? open("7 · Снять с паузы…", "frequency")
              : open("7 · Поставить на паузу…", "pause"),
          ],
        ],
      };
    case "search":
      return view.state === "ask"
        ? {
            lines: [
              "Найти новость сейчас",
              "",
              `Бот найдёт новость и напишет пост. ${
                automatic
                  ? "Пост сразу выйдет в канале ⚠️"
                  : "В канал он попадёт только после вашей проверки."
              }`,
              "",
              "Один поиск тратит деньги на ИИ, как обычный запуск по расписанию.",
            ],
            rows: [
              [tap("Начать поиск · платный", { kind: "search" }, "success")],
              [open("Отмена", "home")],
            ],
          }
        : {
            lines: [
              view.state === "queued" ? "Поиск начат" : "Поиск уже идёт, второй я не начинал",
              "",
              "Результат придёт в этот чат отдельным сообщением. Панелью можно пользоваться дальше.",
            ],
            rows: [back("home")],
          };
    case "posts": {
      const latest = view.posts[0];
      const url = latest && postUrl(view.channelId, latest.messageId);
      return {
        lines: [
          ...(view.review
            ? [
                "Ждёт вашего решения",
                `«${title(view.review.body)}»`,
                ...(view.review.waiting > 1
                  ? [`Всего таких черновиков: ${view.review.waiting}. Следующий появится после этого.`]
                  : []),
                "",
              ]
            : []),
          "Последние посты",
          ...(view.posts.length
            ? view.posts.map((post) => `• ${when(post.publishedAt, now)} · ${title(post.text)}`)
            : ["Постов ещё не было."]),
        ],
        rows: [
          ...(view.review
            ? [[open("Прочитать черновик", "draft")], ...decisionRows(view.review)]
            : []),
          ...(url ? [[{ text: "Открыть последний пост", url }]] : []),
          back("home"),
        ],
      };
    }
    case "draft":
      return {
        lines: [view.review.body],
        rows: [...decisionRows(view.review), back("posts")],
      };
    case "errors": {
      const issues = [
        ...new Set(
          view.events.flatMap((event) =>
            !event.resolved && event.issueNumber !== null ? [event.issueNumber] : [],
          ),
        ),
      ].slice(0, 3);
      return {
        lines: [
          "Ошибки за 7 дней",
          "",
          ...(view.events.length
            ? [
                ...view.events.flatMap((event) => [...eventLines(event, now), ""]),
                ...(view.total > view.events.length
                  ? [`Показаны ${view.events.length} из ${view.total}.`]
                  : []),
                "Жёлтый значит, что ошибка ещё не исправлена. Каждая ошибка сама становится задачей для Claude.",
              ]
            : ["🟢 Ошибок не было."]),
        ],
        rows: [
          ...issues.map((issue) => [
            { text: `Открыть задачу #${issue}`, url: `${REPOSITORY_URL}/issues/${issue}` },
          ]),
          back("home"),
        ],
      };
    }
    case "settings": {
      const war = settings.excluded_topic_codes.includes(WAR);
      return {
        lines: [
          "Настройки",
          "",
          "Изменения сохраняются сразу и действуют со следующего поиска.",
          `Следующий поиск: ${nextRun(view)}`,
        ],
        rows: [
          [open(`1 · Как часто · ${lower(intervalLabel(settings.schedule_interval_minutes))}`, "frequency")],
          [open(`2 · Темы · ${topicCount}`, "topics")],
          [open(`3 · Язык · ${lower(LANGUAGES[settings.language_code] ?? settings.language_code)}`, "language")],
          [open(`4 · Публикация · ${automatic ? "сразу ⚠️" : "после проверки"}`, "approval")],
          [
            tap(`5 · Ночная пауза 22:00–08:00 · ${settings.quiet_hours_enabled ? "да" : "нет"}`, {
              kind: "quiet",
              enabled: !settings.quiet_hours_enabled,
              version,
            }),
          ],
          [
            war
              ? open("6 · Новости о войне · пропускать", "war")
              : tap("6 · Новости о войне · показывать ⚠️", {
                  kind: "war",
                  excluded: true,
                  version,
                }),
          ],
          back("home"),
        ],
      };
    }
    case "frequency":
      return {
        lines: [
          "Как часто искать новости",
          "",
          ...(paused ? ["Сейчас бот на паузе. Выберите, как часто искать, и он снова начнёт работать."] : []),
          "Чем чаще поиск, тем больше расход на ИИ.",
          `Следующий поиск: ${nextRun(view)}`,
        ],
        rows: [
          ...rowsOfTwo(
            INTERVALS.map(([minutes, label]) =>
              choice(label, settings.schedule_interval_minutes === minutes, {
                kind: "interval",
                minutes,
                version,
              }),
            ),
          ),
          back(paused ? "home" : "settings"),
        ],
      };
    case "topics":
      return {
        lines: [
          "Темы",
          "",
          "Бот ищет новости только по отмеченным темам.",
          ...(settings.custom_topics.length
            ? [`Ваши темы: ${settings.custom_topics.join(", ")}`]
            : []),
          "Свою тему можно добавить командой /settings.",
        ],
        rows: [
          ...rowsOfTwo(
            Object.entries(TOPICS).map(([code, label]) => {
              const selected = settings.topic_codes.includes(code);
              return choice(label, selected, { kind: "topic", code, selected: !selected, version });
            }),
          ),
          back("settings"),
        ],
      };
    case "language":
      return {
        lines: ["Язык постов"],
        rows: [
          ...Object.entries(LANGUAGES).map(([code, label]) => [
            choice(label, settings.language_code === code, { kind: "language", code, version }),
          ]),
          back("settings"),
        ],
      };
    case "approval":
      return automatic
        ? {
            lines: [
              "Публикация сразу включена ⚠️",
              "",
              "Посты выходят в канале без вашей проверки.",
            ],
            rows: [
              [tap("Вернуть проверку", { kind: "approval", policy: "manual", version }, "success")],
              back("settings"),
            ],
          }
        : {
            lines: [
              "Публикация",
              "",
              "Сейчас каждый пост сначала приходит вам. Если включить публикацию сразу, посты будут выходить без вашей проверки.",
            ],
            rows: [
              [tap("Публиковать сразу ⚠️", { kind: "approval", policy: "automatic", version })],
              back("settings"),
            ],
          };
    case "war":
      return {
        lines: [
          "Показывать новости о войне? ⚠️",
          "",
          `Сейчас бот такие новости пропускает. Если разрешить, они смогут ${
            automatic ? "сразу выйти в канале, без вашей проверки" : "прийти вам на проверку"
          }.`,
        ],
        rows: [
          [tap("Разрешить новости о войне ⚠️", { kind: "war", excluded: false, version })],
          [open("Отмена", "settings")],
        ],
      };
    case "costs": {
      const { summary, posts } = view.usage;
      const partial = summary.priced_request_count < summary.request_count;
      return {
        lines: [
          "📊 Расходы за сегодня",
          "",
          `Потрачено на ИИ: ${usd(summary.estimated_cost_usd)}`,
          `Постов вышло: ${summary.published_post_count}`,
          ...(posts.length
            ? [
                "",
                ...posts.map(
                  (post) =>
                    `• ${when(post.published_at, now)} · ${post.usage_request_count > 0 ? usd(post.estimated_cost_usd) : "нет данных"}`,
                ),
              ]
            : []),
          "",
          "Это оценка по обычным ценам. Настоящий счёт может быть другим.",
          ...(partial
            ? [
                `Цена известна для ${summary.priced_request_count} из ${summary.request_count} запросов, остальные в сумму не вошли.`,
              ]
            : []),
        ],
        rows: [back("home")],
      };
    }
    case "release": {
      const { version: name, startedAt, notes } = view.release;
      return {
        lines: [
          `Версия ${name}`,
          `🟢 Бот · работает, последний запуск: ${when(startedAt, now)}`,
          ...(notes ? ["", notes.trim()] : []),
          "",
          "Обновления выходят сами после проверки.",
        ],
        rows: [
          [{ text: "Все версии на GitHub", url: `${REPOSITORY_URL}/tags` }],
          back("home"),
        ],
      };
    }
    case "pause":
      return {
        lines: [
          "Поставить бота на паузу?",
          "",
          "Поисков и постов по расписанию не будет, пока вы не снимете паузу. Уже начатый поиск закончится. Старые посты останутся в канале. Кнопка «Найти новость сейчас» продолжит работать.",
        ],
        rows: [
          [tap("Поставить на паузу", { kind: "interval", minutes: null, version })],
          [open("Отмена", "home")],
        ],
      };
  }
}

export function renderTelegramPanel(view: TelegramPanelView): TelegramPanelMessage {
  const { lines, rows } = renderPage(view);
  const text = [...(view.notice ? [view.notice, ""] : []), ...lines].join("\n");
  return {
    text: capped(text, MESSAGE_LIMIT),
    reply_markup: { inline_keyboard: rows },
  };
}
