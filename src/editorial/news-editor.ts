import { validateMessage } from "../telegram/transport/telegram-bot-api.client.js";

/** The editor persona a draft is credited to. Ported from `src/editor.js`. */
export type NewsEditor = Readonly<{ key: string; name: string }>;

/** Written in Latin letters in the byline; any other editor keeps the name as configured. */
export const DEFAULT_NEWS_EDITOR: NewsEditor = Object.freeze({
  key: "mikhail-onest",
  name: "Михаил Онест",
});

export function getNewsEditor(env: NodeJS.ProcessEnv = process.env): NewsEditor {
  const key = env.NEWS_EDITOR_KEY?.trim() || DEFAULT_NEWS_EDITOR.key;
  const name = env.NEWS_EDITOR_NAME?.trim() || DEFAULT_NEWS_EDITOR.name;
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(key)) {
    throw new Error("NEWS_EDITOR_KEY must be a lowercase slug");
  }
  if (name.length < 2 || name.length > 80 || /[\r\n]/.test(name)) {
    throw new Error("NEWS_EDITOR_NAME must contain 2-80 characters on one line");
  }
  return Object.freeze({ key, name });
}

const DEFAULT_EDITOR_BYLINE_NAME = "Michail Honest";

const BYLINES: Record<string, (name: string) => string> = {
  en: (name) => `Found and prepared for you by ${name}`,
  uk: (name) => `Знайшов і підготував для вас: ${name}`,
  de: (name) => `Für Sie gefunden und aufbereitet von ${name}`,
};

/** Puts the byline above the list of sources, or last when there is none. */
export function appendEditorCredit(
  text: string,
  editor: NewsEditor,
  languageCode = "en",
): string {
  const isDefault =
    editor.key === DEFAULT_NEWS_EDITOR.key && editor.name === DEFAULT_NEWS_EDITOR.name;
  const byline = (BYLINES[languageCode] ?? BYLINES.en!)(
    isDefault ? DEFAULT_EDITOR_BYLINE_NAME : editor.name,
  );
  if (text.includes(byline)) return text;
  const sources = /\n\s*(Sources?|Quellen?|Джерела|Джерело):\s*\n/iu.exec(text);
  return validateMessage(
    sources
      ? `${text.slice(0, sources.index).trim()}\n\n${byline}\n\n${text.slice(sources.index).trimStart()}`
      : `${text.trim()}\n\n${byline}`,
  );
}
