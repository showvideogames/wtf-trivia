// The RELEASE package for moving the live What The Fudge site onto the shared
// studio database (supabase/staging-move/release/RUNBOOK.md). Generated from
// the same reviewed sources as the preview packages, so the committed bytes are
// reproducible (`node tools/staging-move/release.mjs build --check`).
//
// R0001 creates the whole live schema in `wtf` in ONE transaction:
//   * content tables (games without the preview's fixture-only id check),
//     community tables, and the sign-in layer copied verbatim from the reviewed
//     candidate through the same allow-lists as 0003 (signinCandidateStatements);
//   * the public reads PUBLISHED games only; Studio admins read and write all;
//     no function runs for PUBLIC; Delete account is a held stub;
//   * never: a foreign key to auth.users, any account-deleting function, the
//     anonymous-guest handoff, Storage or Auth DDL/DML (the bucket is created
//     through the Storage API);
//   * fail-closed guards (schema wtf must be empty: the synthetic preview is
//     retired first; the target must not be WTF's own source project), bounded
//     lock/statement timeouts, an in-transaction proof that nothing outside wtf
//     changed (catalog metadata only), and its receipt row in the same transaction.
// R0001 down removes everything in wtf and leaves the empty schema (it stays
// listed in the Data API's exposed schemas). It refuses while anything OUTSIDE
// wtf depends on a wtf object (so CASCADE can only remove wtf's own objects),
// while player rows exist unless the transaction sets wtf_release.discard_players
// = 'yes', and when wtf.games differs from the last release receipt (Studio
// edits after the switch) unless it sets wtf_release.discard_content = 'yes'.
//
// The release proof is WIDER than the preview's: besides schemas, relations,
// policies and functions it covers constraints, triggers, defaults, columns,
// indexes, owners, schema and default privileges, function security settings,
// roles and memberships, role settings, event triggers and publications.

import { createHash } from "node:crypto";
import { GAMES_DDL, NON_APP_SCHEMAS, closing as closingWith, header, lit, opening as openingWith, signinCandidateStatements, SIGNIN_FUNCTIONS, SIGNIN_TABLES } from "./preview-package.mjs";

export const RELEASE_DIR = "supabase/staging-move/release";
export const RELEASE_VERSION = "wtf-release-r0001";
export const RELEASE_POLICIES = Object.freeze(["wtf_release_games_read_published", "wtf_release_puzzle_stats_read", "wtf_release_favorite_counts_read",
  "wtf_release_games_admin_read", "wtf_release_games_admin_insert", "wtf_release_games_admin_update", "wtf_release_games_admin_delete"]);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

const OUTSIDE = (ns) => `${ns} <> 'wtf' and ${ns} !~ '^pg_(temp|toast_temp)_' and ${ns} <> 'pg_toast'`;
/**
 * The release's fingerprint of catalog metadata OUTSIDE schema wtf. Metadata only: no table
 * rows, no auth rows. Run with search_path = pg_catalog (so regclass/regproc text is qualified).
 */
export const RELEASE_FINGERPRINT_SQL = `(select md5(string_agg(x, E'\\n' order by x)) from (
  select 'ns:' || n.nspname || ':' || n.nspowner::regrole::text || ':' || coalesce(n.nspacl::text, '') from pg_catalog.pg_namespace n
   where ${OUTSIDE("n.nspname")}
  union all
  select 'rel:' || n.nspname || '.' || c.relname || ':' || c.relkind::text || ':' || c.relrowsecurity::text || ':' || c.relforcerowsecurity::text || ':' || c.relowner::regrole::text || ':' || coalesce(c.relacl::text, '')
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where ${OUTSIDE("n.nspname")} and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S', 'i', 'I')
  union all
  select 'col:' || c.oid::regclass::text || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.attgenerated::text || ':' || coalesce(a.attacl::text, '')
    from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where ${OUTSIDE("n.nspname")} and c.relkind in ('r', 'p', 'v', 'm', 'f') and a.attnum > 0 and not a.attisdropped
  union all
  select 'def:' || c.oid::regclass::text || '.' || d.adnum || ':' || md5(pg_get_expr(d.adbin, d.adrelid))
    from pg_catalog.pg_attrdef d join pg_catalog.pg_class c on c.oid = d.adrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where ${OUTSIDE("n.nspname")}
  union all
  select 'con:' || n.nspname || '.' || k.conname || ':' || k.conrelid::regclass::text || ':' || k.contypid::regtype::text || ':' || k.contype::text || ':' || md5(pg_get_constraintdef(k.oid))
    from pg_catalog.pg_constraint k join pg_catalog.pg_namespace n on n.oid = k.connamespace
   where ${OUTSIDE("n.nspname")}
  union all
  select 'trg:' || t.tgrelid::regclass::text || '.' || t.tgname || ':' || t.tgfoid::regprocedure::text || ':' || t.tgenabled::text
    from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where ${OUTSIDE("n.nspname")}
  union all
  select 'pol:' || p.schemaname || '.' || p.tablename || '.' || p.policyname || ':' || p.cmd || ':' || p.permissive || ':' || array_to_string(p.roles, ',') || ':' || coalesce(p.qual, '') || ':' || coalesce(p.with_check, '')
    from pg_catalog.pg_policies p where p.schemaname <> 'wtf'
  union all
  select 'fn:' || p.oid::regprocedure::text || ':' || md5(coalesce(p.prosrc, '')) || ':' || p.prosecdef::text || ':' || coalesce(p.proconfig::text, '') || ':' || p.proowner::regrole::text || ':' || coalesce(p.proacl::text, '')
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where ${OUTSIDE("n.nspname")}
  union all
  select 'dacl:' || d.defaclrole::regrole::text || ':' || coalesce(n.nspname, '*') || ':' || d.defaclobjtype::text || ':' || coalesce(d.defaclacl::text, '')
    from pg_catalog.pg_default_acl d left join pg_catalog.pg_namespace n on n.oid = d.defaclnamespace
   where n.nspname is distinct from 'wtf'
  union all
  select 'role:' || r.rolname || ':' || r.rolsuper::text || r.rolinherit::text || r.rolcreaterole::text || r.rolcreatedb::text || r.rolcanlogin::text || r.rolreplication::text || r.rolbypassrls::text
    from pg_catalog.pg_roles r
  union all
  select 'mem:' || m.roleid::regrole::text || '>' || m.member::regrole::text || ':' || m.admin_option::text from pg_catalog.pg_auth_members m
  union all
  select 'set:' || s.setdatabase || ':' || s.setrole || ':' || coalesce(s.setconfig::text, '') from pg_catalog.pg_db_role_setting s
  union all
  select 'evt:' || e.evtname || ':' || e.evtevent || ':' || e.evtfoid::regprocedure::text || ':' || e.evtenabled::text from pg_catalog.pg_event_trigger e
  union all
  select 'pub:' || p.pubname || ':' || p.puballtables::text || ':' || coalesce((select string_agg(r.prrelid::regclass::text, ',' order by r.prrelid::regclass::text)
      from pg_catalog.pg_publication_rel r join pg_catalog.pg_class c on c.oid = r.prrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname <> 'wtf'), '')
    from pg_catalog.pg_publication p
) m(x))`;

/**
 * How many objects OUTSIDE wtf depend on an object in wtf (a foreign key, trigger, default,
 * column type, view, policy …). DROP SCHEMA wtf CASCADE would silently remove them, so the
 * down script refuses unless this is 0. Unknown kinds of dependent count as outside (fail closed).
 */
export const OUTSIDE_DEPENDENTS_SQL = `(select count(distinct (d.classid, d.objid)) from pg_catalog.pg_depend d
  where d.deptype in ('n', 'a')
    and ((d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid in (select oid from pg_catalog.pg_class where relnamespace = to_regnamespace('wtf')))
      or (d.refclassid = 'pg_catalog.pg_proc'::regclass and d.refobjid in (select oid from pg_catalog.pg_proc where pronamespace = to_regnamespace('wtf')))
      or (d.refclassid = 'pg_catalog.pg_type'::regclass and d.refobjid in (select oid from pg_catalog.pg_type where typnamespace = to_regnamespace('wtf')))
      or (d.refclassid = 'pg_catalog.pg_namespace'::regclass and d.refobjid = to_regnamespace('wtf')))
    and coalesce(case d.classid
      when 'pg_catalog.pg_class'::regclass then (select relnamespace from pg_catalog.pg_class where oid = d.objid)
      when 'pg_catalog.pg_proc'::regclass then (select pronamespace from pg_catalog.pg_proc where oid = d.objid)
      when 'pg_catalog.pg_type'::regclass then (select typnamespace from pg_catalog.pg_type where oid = d.objid)
      when 'pg_catalog.pg_constraint'::regclass then (select connamespace from pg_catalog.pg_constraint where oid = d.objid)
      when 'pg_catalog.pg_trigger'::regclass then (select c.relnamespace from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid where t.oid = d.objid)
      when 'pg_catalog.pg_attrdef'::regclass then (select c.relnamespace from pg_catalog.pg_attrdef a join pg_catalog.pg_class c on c.oid = a.adrelid where a.oid = d.objid)
      when 'pg_catalog.pg_policy'::regclass then (select c.relnamespace from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid where p.oid = d.objid)
      when 'pg_catalog.pg_rewrite'::regclass then (select c.relnamespace from pg_catalog.pg_rewrite r join pg_catalog.pg_class c on c.oid = r.ev_class where r.oid = d.objid)
    end, 0) is distinct from to_regnamespace('wtf'))`;

/** A digest of every wtf.games row (the content a switch-back would lose); 'empty' for none. */
export const GAMES_STATE_SQL = `(select coalesce(md5(string_agg(md5(to_jsonb(g)::text), '' order by g.id)), 'empty') from wtf.games g)`;

/**
 * Which wtf functions each API role may run after R0001. Asserted inside the transaction, so a
 * project-wide default privilege (pg_default_acl) granting more fails the install. account_email
 * (SECURITY DEFINER, returns a shared auth user's email) must never be callable by them.
 */
export const ANON_EXECUTE = Object.freeze(["is_wtf_admin", "ping", "set_updated_at", "wtf_slugify", "wtf_uid"]);
export const AUTHENTICATED_EXECUTE = Object.freeze(["complete_my_game", "delete_my_account", "ensure_account", "import_device_history", "is_wtf_admin", "my_account",
  "my_reconciled_player_stats", "ping", "set_puzzle_favorite", "set_updated_at", "wtf_beta_editing", "wtf_puzzle_has_plays", "wtf_slugify", "wtf_uid"]);
const executable = (role) => `(select coalesce(string_agg(p.proname, ',' order by p.proname), '') from pg_catalog.pg_proc p where p.pronamespace = to_regnamespace('wtf') and has_function_privilege('${role}', p.oid, 'EXECUTE'))`;

const opening = (label) => openingWith(label, RELEASE_FINGERPRINT_SQL);
const closing = (label) => closingWith(label, RELEASE_FINGERPRINT_SQL);

const FIXTURE_CHECK = "  -- Fixtures only: a real puzzle id cannot be stored in this preview schema.\n  constraint games_preview_fixture_id check (id ~ '^pv-[0-9]{4}$'),\n";

/** The live games table: the preview's DDL without the fixture-only id check. */
export function releaseGamesDdl() {
  if (!GAMES_DDL.includes(FIXTURE_CHECK)) throw new Error("release: the preview games DDL changed; review the release DDL");
  return GAMES_DDL.replace(FIXTURE_CHECK, "");
}

const RECEIPT_DDL = `create table wtf.release_receipt (
  id bigint generated always as identity primary key,
  step text not null,
  detail text not null,
  applied_at timestamptz not null default now(),
  applied_by text not null default current_user,
  games_state text
);`;

const COMMUNITY_DDL = `create table wtf.puzzle_stats (
  puzzle_id text primary key references wtf.games(id) on delete cascade,
  total_finished integer not null default 0,
  total_score integer not null default 0,
  perfect_count integer not null default 0,
  total_questions integer not null default 0,
  question_correct_counts jsonb not null default '[]'::jsonb,
  question_answer_counts jsonb not null default '[]'::jsonb,
  score_histogram jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table wtf.puzzle_favorite_counts (
  puzzle_id text primary key references wtf.games(id) on delete cascade,
  favorite_count integer not null default 0 check (favorite_count >= 0),
  updated_at timestamptz not null default now()
);`;

export function releaseSchemaSql() {
  const statements = signinCandidateStatements();
  return `${header(`WTF RELEASE R0001 (${RELEASE_VERSION}): the live schema in the shared studio database`, [
    "Content, community and sign-in tables, functions, triggers and named policies, all in schema wtf.",
    `${statements.length} sign-in statements copied verbatim (allow-listed) from wtf_namespace.generated.sql`,
    "(only change: the PostgreSQL 17-only MAINTAIN privilege dropped from grant lists).",
    "Never: a foreign key to auth.users, an account-deleting function, the anonymous handoff, Auth or Storage DDL/DML.",
    "Refuses unless schema wtf is EMPTY (retire the synthetic preview first) and the target is not WTF's own project.",
    "One transaction; lock_timeout 3s, statement_timeout 30s; metadata self-check; receipt in the same transaction.",
    "Undo: R0001_wtf_release_schema.down.sql. Run through tools/staging-move/release.mjs with signed gates.",
  ])}
${opening(RELEASE_VERSION)}
set local check_function_bodies = false;

do $guard$
begin
  if to_regclass('public.games') is not null then
    raise exception '${RELEASE_VERSION}: public.games exists: this is WTF''s own (source) project, not the shared database; nothing was changed';
  end if;
  if to_regnamespace('wtf') is not null and (
       exists (select 1 from pg_class c where c.relnamespace = to_regnamespace('wtf'))
    or exists (select 1 from pg_proc p where p.pronamespace = to_regnamespace('wtf'))
    or exists (select 1 from pg_type t where t.typnamespace = to_regnamespace('wtf') and t.typrelid = 0 and t.typtype in ('c', 'd', 'e', 'r'))) then
    raise exception '${RELEASE_VERSION}: schema wtf already holds objects (the synthetic preview? retire it first); nothing was changed';
  end if;
end
$guard$;

create schema if not exists wtf;
comment on schema wtf is 'What The Fudge Trivia (${RELEASE_VERSION}). Owned by WTF alone; shares only auth users with the other studio games and never deletes one.';
revoke all on schema wtf from public;
grant usage on schema wtf to anon, authenticated, service_role;

${RECEIPT_DDL}

${releaseGamesDdl()}

${COMMUNITY_DDL}

alter table wtf.release_receipt enable row level security;
alter table wtf.games enable row level security;
alter table wtf.puzzle_stats enable row level security;
alter table wtf.puzzle_favorite_counts enable row level security;

-- ---- sign-in layer: verbatim from the reviewed candidate (allow-listed) ----
${statements.join("\n\n")}

-- ---- release-specific ----
-- No function runs for PUBLIC: only the explicit, reviewed role grants above apply.
revoke execute on all functions in schema wtf from public;

insert into wtf.wtf_flags (name, enabled, note)
values ('beta_editing', false, 'Temporary beta override of the played question lock (0005). Off.');

-- Delete account is HELD for the studio-wide review: refuses (approved sentence), deletes nothing.
create function wtf.delete_my_account() returns boolean
language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'Deleting a WTF Trivia account is paused while studio-wide account handling is reviewed. Nothing was deleted.' using errcode = 'P0001';
end;
$$;
revoke all on function wtf.delete_my_account() from public, anon, authenticated;
grant execute on function wtf.delete_my_account() to authenticated, service_role;

-- Who reads what: everyone the PUBLISHED games and the community numbers; Studio admins everything.
create policy wtf_release_games_read_published on wtf.games for select to anon, authenticated using (status = 'published');
create policy wtf_release_puzzle_stats_read on wtf.puzzle_stats for select to anon, authenticated using (true);
create policy wtf_release_favorite_counts_read on wtf.puzzle_favorite_counts for select to anon, authenticated using (true);
create policy wtf_release_games_admin_read on wtf.games for select to authenticated using (wtf.is_wtf_admin());
create policy wtf_release_games_admin_insert on wtf.games for insert to authenticated with check (wtf.is_wtf_admin());
create policy wtf_release_games_admin_update on wtf.games for update to authenticated using (wtf.is_wtf_admin()) with check (wtf.is_wtf_admin());
create policy wtf_release_games_admin_delete on wtf.games for delete to authenticated using (wtf.is_wtf_admin());

revoke all on wtf.release_receipt, wtf.games, wtf.puzzle_stats, wtf.puzzle_favorite_counts from public, anon, authenticated;
grant select on wtf.games, wtf.puzzle_stats, wtf.puzzle_favorite_counts to anon, authenticated;
grant insert, update, delete on wtf.games to authenticated;   -- RLS: admins only
grant all on wtf.release_receipt, wtf.games, wtf.puzzle_stats, wtf.puzzle_favorite_counts to service_role;

-- Who may run what, asserted (a project-wide default privilege must not widen it).
do $exec$
begin
  if ${executable("anon")} is distinct from ${lit(ANON_EXECUTE.join(","))} then
    raise exception '${RELEASE_VERSION}: the public (anon) role could run unexpected wtf functions: %; nothing was changed', ${executable("anon")};
  end if;
  if ${executable("authenticated")} is distinct from ${lit(AUTHENTICATED_EXECUTE.join(","))} then
    raise exception '${RELEASE_VERSION}: signed-in players could run unexpected wtf functions: %; nothing was changed', ${executable("authenticated")};
  end if;
end
$exec$;

insert into wtf.release_receipt (step, detail, games_state)
values ('schema', '${RELEASE_VERSION}: ${3 + SIGNIN_TABLES.length} tables, ${SIGNIN_FUNCTIONS.length} functions + held delete stub; no auth FK', ${GAMES_STATE_SQL});

${closing(RELEASE_VERSION)}`;
}

export function releaseDownSql() {
  return `${header(`WTF RELEASE R0001 DOWN: remove the live schema objects from the shared database`, [
    "Refuses unless the R0001 receipt is present; while anything OUTSIDE wtf depends on a wtf object;",
    "while WTF player/account rows exist unless this transaction sets wtf_release.discard_players = 'yes';",
    "and when wtf.games differs from the last release receipt unless it sets wtf_release.discard_content = 'yes'",
    "(release.mjs --discard-players / --discard-content, each needing its rollback_discard entry in the gates file).",
    "Drops everything in schema wtf and recreates it EMPTY (it stays in the Data API's exposed schemas).",
    "Storage files are removed through the Storage API (release.mjs cleanup-storage), never here.",
    "Auth users are never touched. The old WTF project is never touched by any release step.",
  ])}
${opening(`${RELEASE_VERSION} down`)}

do $guard$
begin
  if to_regclass('wtf.release_receipt') is null then
    raise exception '${RELEASE_VERSION} down: no release receipt in schema wtf; nothing was changed';
  end if;
  if not exists (select 1 from wtf.release_receipt where step = 'schema' and detail like '${RELEASE_VERSION}:%') then
    raise exception '${RELEASE_VERSION} down: no ${RELEASE_VERSION} schema receipt; nothing was changed';
  end if;
  if ((select count(*) from wtf.players) + (select count(*) from wtf.accounts) + (select count(*) from wtf.game_records)) > 0
     and current_setting('wtf_release.discard_players', true) is distinct from 'yes' then
    raise exception '${RELEASE_VERSION} down: WTF player/account rows exist (activity after the switch?); set wtf_release.discard_players only with the owner''s approval; nothing was changed';
  end if;
  if (select r.games_state from wtf.release_receipt r where r.games_state is not null order by r.id desc limit 1) is distinct from ${GAMES_STATE_SQL}
     and current_setting('wtf_release.discard_content', true) is distinct from 'yes' then
    raise exception '${RELEASE_VERSION} down: wtf.games changed since the last release step (Studio edits after the switch?); export them first (release.mjs export-shared) and set wtf_release.discard_content only with the owner''s approval; nothing was changed';
  end if;
  if ${OUTSIDE_DEPENDENTS_SQL} > 0 then
    raise exception '${RELEASE_VERSION} down: % object(s) outside schema wtf depend on wtf objects and would be dropped with it; nothing was changed', ${OUTSIDE_DEPENDENTS_SQL};
  end if;
end
$guard$;

drop schema wtf cascade;
create schema wtf;
revoke all on schema wtf from public;
grant usage on schema wtf to anon, authenticated, service_role;
comment on schema wtf is 'EMPTY after the ${RELEASE_VERSION} down script. Remove it from the exposed schemas before dropping it.';

${closing(`${RELEASE_VERSION} down`)}`;
}

export function releaseFiles() {
  return new Map([
    ["R0001_wtf_release_schema.sql", Buffer.from(releaseSchemaSql())],
    ["R0001_wtf_release_schema.down.sql", Buffer.from(releaseDownSql())],
  ]);
}

export function releaseManifest(files) {
  return {
    format: "wtf-release-package/2",
    version: RELEASE_VERSION,
    schema: "wtf",
    policies: RELEASE_POLICIES,
    non_app_schemas_checked_by_preview: NON_APP_SCHEMAS.length,
    anon_execute: ANON_EXECUTE,
    authenticated_execute: AUTHENTICATED_EXECUTE,
    files: [...files].map(([p, b]) => ({ path: p, size: b.length, sha256: sha256(b) })).sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

export { lit };
