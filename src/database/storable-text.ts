/**
 * PostgreSQL refuses a NUL character in any text, and half of a surrogate pair
 * in JSON. Both can arrive from outside: a `JSON.parse` error quotes a piece of
 * the page it was given, and a text cut at a fixed length can end inside an
 * emoji. One such character in the notes of a search used to fail the whole run.
 */
export function storable<T>(value: T): T {
  if (typeof value === "string") {
    return value.replaceAll("\u0000", "").replace(/\p{Surrogate}/gu, "\uFFFD") as T;
  }
  if (Array.isArray(value)) return value.map((item) => storable(item)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [storable(key), storable(item)]),
    ) as T;
  }
  return value;
}
