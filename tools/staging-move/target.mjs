// Explicit, fail-closed targets for the staging move.
//
// Every command that touches a database or a storage service names its target
// with a JSON file (never a bare URL on the command line):
//
//   {
//     "role": "source" | "destination",
//     "label": "wtf-source-live",              // [a-z0-9-], 3-40 characters
//     "project_ref": "abcdefghijklmnopqrst",    // REQUIRED for anything not on this machine
//     "db": { "host": "...", "port": 5432, "database": "postgres", "user": "postgres", "sslmode": "require" },
//     "password_file": "/abs/path",            // mode 0600, outside git or under .runtime/
//     "storage_origin": "https://<ref>.supabase.co",
//     "service_key_file": "/abs/path",         // destination only (Storage uploads); mode 0600
//     "expect_tables": ["public.accounts"]      // destination only: tables that prove it is the shared project
//   }
//
// Rules (each enforced here, each refusal says why):
//   * A target whose database or storage host is not loopback is refused unless
//     BOTH WTF_MOVE_HOSTED_TARGET=<label> is exported AND --confirm-target <label>
//     is passed, it names a project_ref that its db host/user and storage origin
//     agree with, and it uses TLS (sslmode require/verify-ca/verify-full, https).
//   * Secrets are read from files with no group/other permissions, passed to psql
//     only through its environment (never argv), and redacted from every error.
//   * The SOURCE connection is read-only twice over: every script runs inside
//     BEGIN ... READ ONLY (checked with current_setting before any query), and
//     only SELECT/WITH statements built by this tool are accepted.
//   * Source and destination must differ (host+port+database, storage origin, project).

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);
const LABEL = /^[a-z0-9][a-z0-9-]{2,39}$/;
const REF = /^[a-z]{20}$/;

export const isLoopbackHost = (h) => LOOPBACK.has(String(h));

function fail(msg) {
  throw new Error(`REFUSING: ${msg}`);
}

/** The permission check every secret file must pass. Exported for tests. */
export function secretFileProblem(file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return "must be an absolute path";
  const rel = path.relative(ROOT, file);
  const insideRepo = !rel.startsWith("..") && !path.isAbsolute(rel);
  if (insideRepo && !rel.startsWith(".runtime" + path.sep)) return "is inside the repository but not under .runtime/ (git-ignored)";
  let st;
  try { st = statSync(file); } catch { return "does not exist"; }
  if (!st.isFile()) return "is not a regular file";
  if ((st.mode & 0o077) !== 0) return `is readable by group/others (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`;
  return null;
}

function readSecret(file, what) {
  const why = secretFileProblem(file);
  if (why) fail(`${what} ${why}`);
  const v = readFileSync(file, "utf8").trim();
  if (!v) fail(`${what} is empty`);
  return v;
}

/**
 * Validate a target spec for `role`. Pure (no file reads besides secret checks
 * when `checkSecrets`), so the hosted gate can be unit-tested without a network.
 */
export function validateTarget(spec, role, { env = process.env, confirm = null, checkSecrets = true } = {}) {
  if (!spec || typeof spec !== "object") fail("target is not an object");
  if (spec.role !== role) fail(`target role is ${JSON.stringify(spec.role)}, this command needs a ${role}`);
  if (!LABEL.test(String(spec.label ?? ""))) fail("target label must be 3-40 characters of a-z, 0-9 and -");
  const db = spec.db ?? {};
  for (const k of ["host", "port", "database", "user"]) if (db[k] === undefined || db[k] === "") fail(`target db.${k} is missing`);
  if (!Number.isInteger(Number(db.port))) fail("target db.port is not a number");
  let storage = null;
  if (spec.storage_origin !== undefined) {
    try { storage = new URL(spec.storage_origin); } catch { fail("target storage_origin is not a URL"); }
    if (storage.origin !== spec.storage_origin) fail("target storage_origin must be a bare origin (scheme://host[:port])");
  }
  const remote = !isLoopbackHost(db.host) || (storage && !isLoopbackHost(storage.hostname));
  if (remote) {
    if (env.WTF_MOVE_HOSTED_TARGET !== spec.label) fail(`target ${spec.label} is not on this machine: export WTF_MOVE_HOSTED_TARGET=${spec.label} (approved runs only)`);
    if (confirm !== spec.label) fail(`target ${spec.label} is not on this machine: pass --confirm-target ${spec.label} (approved runs only)`);
    if (!REF.test(String(spec.project_ref ?? ""))) fail("a target that is not on this machine must name its 20-letter project_ref");
    const ref = spec.project_ref;
    if (!String(db.host).includes(ref) && !String(db.user).includes(ref)) fail(`target db host/user do not belong to project ${ref}`);
    if (!TLS_MODES.has(db.sslmode)) fail("a target that is not on this machine must use sslmode require, verify-ca or verify-full");
    if (storage && (storage.protocol !== "https:" || storage.hostname !== `${ref}.supabase.co`)) fail(`target storage_origin must be https://${ref}.supabase.co`);
  }
  if (role === "destination" && spec.expect_tables !== undefined) {
    if (!Array.isArray(spec.expect_tables) || spec.expect_tables.some((t) => !/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(t))) fail("expect_tables must be schema.table names");
  }
  if (role === "source" && spec.service_key_file !== undefined) fail("a source target must not carry a service key: the source is only ever read");
  if (checkSecrets) {
    if (spec.password_file !== undefined && secretFileProblem(spec.password_file)) fail(`password_file ${secretFileProblem(spec.password_file)}`);
    if (spec.service_key_file !== undefined && secretFileProblem(spec.service_key_file)) fail(`service_key_file ${secretFileProblem(spec.service_key_file)}`);
  }
  return { remote };
}

/** Source and destination must be different places. */
export function assertDistinct(source, destination) {
  const key = (t) => `${String(t.db.host).toLowerCase()}:${t.db.port}/${t.db.database}`;
  if (key(source) === key(destination)) fail("source and destination are the same database");
  if (source.storage_origin && source.storage_origin === destination.storage_origin) fail("source and destination share a storage origin");
  if (source.project_ref && source.project_ref === destination.project_ref) fail("source and destination are the same project");
  if (source.label === destination.label) fail("source and destination have the same label");
}

const WRITE_WORDS = /\b(insert|update|delete|merge|upsert|alter|create|drop|truncate|grant|revoke|copy|call|do|vacuum|reindex|cluster|lock|refresh|comment|security|set\s+role|reset)\b/i;

/** Source SQL must be SELECT/WITH only. Exported for tests. */
export function assertReadOnlySql(sql) {
  const body = String(sql).replace(/'(?:[^']|'')*'/g, "''");
  if (!/^\s*(select|with)\b/i.test(body)) fail("source SQL must start with SELECT or WITH");
  if (/;/.test(body.replace(/;\s*$/, ""))) fail("source SQL must be a single statement");
  if (WRITE_WORDS.test(body)) fail(`source SQL contains a write or session keyword (${body.match(WRITE_WORDS)[0]})`);
  return sql;
}

/** A connection to a validated target. Credentials never leave this object. */
export class PgTarget {
  constructor(spec, role, opts = {}) {
    const { remote } = validateTarget(spec, role, opts);
    this.spec = spec;
    this.role = role;
    this.remote = remote;
    this.label = spec.label;
    this.secrets = [];
    const password = spec.password_file ? readSecret(spec.password_file, "password_file") : "";
    if (password) this.secrets.push(password);
    this.serviceKey = spec.service_key_file ? readSecret(spec.service_key_file, "service_key_file") : null;
    if (this.serviceKey) this.secrets.push(this.serviceKey);
    this.env = {
      PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8",
      PGHOST: String(spec.db.host), PGPORT: String(spec.db.port), PGDATABASE: String(spec.db.database), PGUSER: String(spec.db.user),
      PGPASSWORD: password, PGSSLMODE: spec.db.sslmode || "prefer", PGAPPNAME: `wtf-staging-move-${role}`,
      PGCONNECT_TIMEOUT: "10", PGTZ: "UTC",
    };
  }

  redact(text) {
    let s = String(text ?? "");
    for (const secret of this.secrets) if (secret) s = s.split(secret).join("[redacted]");
    return s;
  }

  /** Raw psql over stdin (meta-commands allowed). Errors carry psql's stderr only, redacted. */
  run(script) {
    try {
      return execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-At"], { input: script, encoding: "utf8", env: this.env, maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch (e) {
      const lines = this.redact(e.stderr || e.message).trim().split("\n").filter((l) => !/^\s*$/.test(l));
      // The server's ERROR line first (the reason), then the last lines of context.
      const first = lines.find((l) => /\b(ERROR|FATAL):/.test(l));
      const msg = [...new Set([first, ...lines.slice(-2)].filter(Boolean))].join(" | ");
      throw new Error(`[${this.label}] ${msg}`);
    }
  }

  /**
   * SOURCE ONLY: run SELECT/WITH statements in ONE repeatable-read, read-only
   * transaction and return each statement's output (one string per statement).
   */
  readOnly(statements) {
    if (this.role !== "source") fail("readOnly() is for the source");
    const marker = `__wtf_move_${Math.random().toString(36).slice(2)}__`;
    const parts = statements.map((s) => `${assertReadOnlySql(s).replace(/;\s*$/, "")};\n\\echo ${marker}`);
    const out = this.run([
      "begin transaction isolation level repeatable read read only;",
      "set local timezone = 'UTC';",
      "set local statement_timeout = '120s';",
      // Proof, from the server, that this transaction cannot write.
      `select case when current_setting('transaction_read_only') = 'on' then 'read-only' else 'WRITABLE' end;`,
      `\\echo ${marker}`,
      ...parts,
      "commit;",
    ].join("\n"));
    const chunks = out.split(marker).map((c) => c.trim());
    if (chunks[0] !== "read-only") fail(`[${this.label}] the source transaction is not read-only`);
    return chunks.slice(1, 1 + statements.length);
  }

  /** DESTINATION ONLY: a script (the caller wraps its own transaction). */
  write(script) {
    if (this.role !== "destination") fail("write() is for the destination");
    return this.run(script);
  }

  /** DESTINATION ONLY: a single query outside an explicit transaction (reads, checks). */
  query(sql) {
    if (this.role === "source") return this.readOnly([sql])[0];
    return this.run(sql);
  }

  get storageOrigin() {
    if (!this.spec.storage_origin) fail(`target ${this.label} has no storage_origin`);
    return this.spec.storage_origin;
  }
}

export function loadTargetFile(file, role, opts = {}) {
  if (!file) fail(`a --${role === "source" ? "source" : "dest"} <target.json> file is required (there is no default target)`);
  let spec;
  try { spec = JSON.parse(readFileSync(file, "utf8")); } catch { fail(`cannot read target file ${path.basename(String(file))}`); }
  return new PgTarget(spec, role, opts);
}

/**
 * A PUBLIC-ONLY target: just the project's URL and its anon (publishable) key,
 * both public by design. No database connection, no secret file. Used for the
 * read-only capability checks the operator can run with non-secret metadata.
 * Not on this machine = the same explicit confirmations as every other target.
 *   { "role": "public", "label": "...", "project_ref": "...", "storage_origin": "https://<ref>.supabase.co", "anon_key": "..." }
 */
export function loadPublicTarget(file, { env = process.env, confirm = null } = {}) {
  if (!file) fail("a --public <target.json> file is required (there is no default target)");
  let spec;
  try { spec = JSON.parse(readFileSync(file, "utf8")); } catch { fail(`cannot read target file ${path.basename(String(file))}`); }
  if (spec.role !== "public") fail(`target role is ${JSON.stringify(spec.role)}, this command needs a public target`);
  if (!LABEL.test(String(spec.label ?? ""))) fail("target label must be 3-40 characters of a-z, 0-9 and -");
  let u;
  try { u = new URL(spec.storage_origin); } catch { fail("target storage_origin is not a URL"); }
  if (u.origin !== spec.storage_origin) fail("target storage_origin must be a bare origin");
  if (typeof spec.anon_key !== "string" || spec.anon_key.length < 20) fail("target needs the project's anon (publishable) key");
  if (spec.service_key_file || spec.password_file) fail("a public target must not carry secrets");
  const remote = !isLoopbackHost(u.hostname);
  if (remote) {
    if (env.WTF_MOVE_HOSTED_TARGET !== spec.label) fail(`target ${spec.label} is not on this machine: export WTF_MOVE_HOSTED_TARGET=${spec.label} (approved runs only)`);
    if (confirm !== spec.label) fail(`target ${spec.label} is not on this machine: pass --confirm-target ${spec.label} (approved runs only)`);
    if (!REF.test(String(spec.project_ref ?? "")) || u.protocol !== "https:" || u.hostname !== `${spec.project_ref}.supabase.co`) fail("a hosted public target must be https://<project_ref>.supabase.co with its 20-letter project_ref");
  }
  return { label: spec.label, remote, storageOrigin: spec.storage_origin, anonKey: spec.anon_key };
}
