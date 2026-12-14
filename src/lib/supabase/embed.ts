/**
 * PostgREST returns a to-one embed (FK or 1:1 PK) as an object `{ ... } | null`,
 * whereas to-many embeds or mocked/legacy test fixtures may use arrays.
 */
export function firstEmbed<T>(value: T | T[] | null | undefined): T | null {
  if (value == null) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}
