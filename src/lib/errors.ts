export interface DbErrorLike {
  code?: string | null;
  message?: string | null;
}

const PG_CODE_MESSAGES: Record<string, string> = {
  "23505": "A matching record already exists.",
  "23503": "A referenced item could not be found.",
  "23514": "Submitted value did not satisfy constraints.",
  "22P02": "Invalid identifier or value format.",
  "22007": "Invalid date or timestamp value.",
  "22023": "Invalid parameter value.",
  "42501": "You do not have permission to perform that action.",
};

/**
 * Sanitize PostgreSQL / PostgREST errors before returning them to a client,
 * assistant transcript, or API response so internal table names, constraint
 * names, and RLS policy text are never leaked.
 */
export function safeDbError(
  err: DbErrorLike | null | undefined,
  fallback = "Could not complete request. Please try again.",
  context?: string,
): string {
  if (!err) return fallback;
  if (process.env.NODE_ENV !== "test") {
    console.error("[db]", context ?? "query", { code: err.code ?? null, message: err.message ?? null });
  }
  const code = err.code ?? "";
  if (code && PG_CODE_MESSAGES[code]) {
    return PG_CODE_MESSAGES[code];
  }
  return fallback;
}

/**
 * Detect missing table/column/RPC errors internally (e.g., when newer app code
 * runs before a pending SQL migration is applied). Never expose raw text.
 */
export function isMissingSchemaError(err: DbErrorLike | null | undefined, identifier?: string): boolean {
  if (!err) return false;
  const code = err.code ?? "";
  if (code === "42P01" || code === "42703" || code === "42883" || code === "PGRST202" || code === "PGRST204" || code === "PGRST205") {
    return true;
  }
  const msg = (err.message ?? "").toLowerCase();
  if (!msg) return false;
  const looksLikeMissing =
    msg.includes("does not exist") ||
    msg.includes("schema cache") ||
    msg.includes("could not find the");
  if (!looksLikeMissing) return false;
  return identifier ? msg.includes(identifier.toLowerCase()) : true;
}
