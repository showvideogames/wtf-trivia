// Which database schema holds the game's tables.
//
// Today WTF Trivia has a Supabase project of its own and its tables sit in
// `public`, the Data API's default, so nothing extra is sent and every
// request is byte-for-byte what it always was.
//
// In a project shared with other studio games (supabase/staging-move/README.md)
// WTF's tables live in their own schema, `wtf`, because `public` already holds
// another game's tables of the same names. PostgREST then needs to be told the
// schema on every request: Accept-Profile for reads, Content-Profile for
// writes and RPCs. supabase-js does the same from its `db.schema` option.

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** The configured schema, or "public" when unset or not a plain identifier. */
export function dbSchema(value) {
  const v = typeof value === "string" ? value.trim() : "";
  return IDENT.test(v) ? v : "public";
}

/**
 * The schema of this build (VITE_SUPABASE_DB_SCHEMA), "public" when unset.
 * `?.` because the link-preview functions (api/) load this module in plain
 * Node, where import.meta.env does not exist; they read their own env.
 */
export const SUPABASE_DB_SCHEMA = dbSchema(import.meta.env?.VITE_SUPABASE_DB_SCHEMA);

/** The PostgREST profile headers for `schema` and an HTTP method; none for `public`. */
export function profileHeaders(schema, method = "GET") {
  if (!schema || schema === "public") return {};
  const m = String(method || "GET").toUpperCase();
  return m === "GET" || m === "HEAD" ? { "Accept-Profile": schema } : { "Content-Profile": schema };
}
