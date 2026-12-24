/**
 * Dots that belong to a word: initials such as "U.S." or "a.m.", and titles
 * such as "Dr.". A capital letter after them says nothing, so an article whose
 * sentence really ends in "U.S." is counted one short. That errs towards
 * publishing: the ceiling exists to stop rambling, not to reject a name.
 *
 * `src/draft.js` holds the same rule for the frozen draft validator.
 */
const ABBREVIATION =
  /(?<![\p{L}\p{N}])(?:(?:\p{L}\.){2,}|(?:Mr|Mrs|Ms|Dr|Prof|St|Sen|Rep|Gov|Gen|Jr|Sr|vs)\.)/gu;

export function countSentences(prose: string): number {
  const text = prose.replace(ABBREVIATION, (match) => match.replaceAll(".", ""));
  return (text.match(/[.!?]+(?=\s|$)/gu) ?? []).length;
}
