import { LANGUAGE_OPTIONS, TOPIC_PRESETS } from "../../settings/domain/news-settings.js";
import {
  TELEGRAM_PANEL_PAGES,
  type TelegramPanelAction,
  type TelegramPanelInterval,
  type TelegramPanelPage,
} from "../telegram-panel.contracts.js";

export const PANEL_CALLBACK_PREFIX = "pnl:";
/** Telegram's limit for `callback_data`. */
const LIMIT_BYTES = 64;
const INTERVALS: ReadonlySet<number> = new Set([60, 180, 360, 720, 1440]);
const PAGES: ReadonlySet<string> = new Set(TELEGRAM_PANEL_PAGES);
const SESSION_ID = /^[a-f0-9]{32,64}$/;

function parts(action: TelegramPanelAction): Array<string | number> {
  switch (action.kind) {
    case "view":
      return ["v", action.page];
    case "search":
      return ["s"];
    case "review":
      return [action.decision === "publish" ? "p" : "r", action.sessionId];
    case "interval":
      return ["i", action.minutes ?? 0, action.version];
    case "topic":
      return [action.selected ? "ta" : "tr", action.code, action.version];
    case "language":
      return ["l", action.code, action.version];
    case "approval":
      return ["a", action.policy === "automatic" ? "a" : "m", action.version];
    case "quiet":
      return ["q", action.enabled ? 1 : 0, action.version];
    case "war":
      return ["w", action.excluded ? 1 : 0, action.version];
  }
}

export function encodePanelCallback(action: TelegramPanelAction): string {
  const data = PANEL_CALLBACK_PREFIX + parts(action).join(":");
  if (Buffer.byteLength(data) > LIMIT_BYTES) {
    throw new Error("Telegram panel callback exceeds 64 bytes");
  }
  return data;
}

export function parsePanelCallback(data: string): TelegramPanelAction | null {
  if (!data.startsWith(PANEL_CALLBACK_PREFIX) || Buffer.byteLength(data) > LIMIT_BYTES) {
    return null;
  }
  const [code, value, rawVersion, ...rest] = data
    .slice(PANEL_CALLBACK_PREFIX.length)
    .split(":");
  if (rest.length) return null;

  if (rawVersion === undefined) {
    if (code === "s" && value === undefined) return { kind: "search" };
    if (value === undefined) return null;
    if (code === "v" && PAGES.has(value)) {
      return { kind: "view", page: value as TelegramPanelPage };
    }
    if ((code === "p" || code === "r") && SESSION_ID.test(value)) {
      return {
        kind: "review",
        decision: code === "p" ? "publish" : "reject",
        sessionId: value,
      };
    }
    return null;
  }

  if (!/^[1-9]\d{0,14}$/.test(rawVersion)) return null;
  const version = Number(rawVersion);
  const flag = value === "1" ? true : value === "0" ? false : null;
  switch (code) {
    case "i":
      if (value === "0") return { kind: "interval", minutes: null, version };
      return INTERVALS.has(Number(value)) && String(Number(value)) === value
        ? { kind: "interval", minutes: Number(value) as TelegramPanelInterval, version }
        : null;
    case "ta":
    case "tr":
      return Object.hasOwn(TOPIC_PRESETS, value)
        ? { kind: "topic", code: value, selected: code === "ta", version }
        : null;
    case "l":
      return Object.hasOwn(LANGUAGE_OPTIONS, value)
        ? { kind: "language", code: value, version }
        : null;
    case "a":
      return value === "a" || value === "m"
        ? { kind: "approval", policy: value === "a" ? "automatic" : "manual", version }
        : null;
    case "q":
      return flag === null ? null : { kind: "quiet", enabled: flag, version };
    case "w":
      return flag === null ? null : { kind: "war", excluded: flag, version };
    default:
      return null;
  }
}
