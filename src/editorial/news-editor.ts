/** The editor persona a draft is credited to. Ported from `src/editor.js`. */
export type NewsEditor = Readonly<{ key: string; name: string }>;

/**
 * The frozen draft module compares the editor with its own copy of this value
 * to pick the localized byline name, so the two must stay equal.
 */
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
