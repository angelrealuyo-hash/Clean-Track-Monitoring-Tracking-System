-- Browser roles get no direct access to CleanTrack's database objects.
--
-- Supabase's default privileges grant its browser roles (anon, authenticated)
-- ALL privileges on every new table, sequence and function in the public
-- schema, and PostgreSQL itself grants EXECUTE on every new function to
-- PUBLIC. Row level security (on, with no policies) already hides every row
-- from those roles, but RLS does not govern TRUNCATE, REFERENCES, TRIGGER,
-- sequence privileges or function EXECUTE. CleanTrack uses the database only
-- from its server, as the owner of these objects, so the browser roles need
-- nothing here.
--
-- What this changes:
--   1. EXECUTE on public.crew_shift_limit() is removed from PUBLIC, anon and
--      authenticated. Its trigger keeps working: PostgreSQL checks EXECUTE on
--      a trigger function only when the trigger is created, not when it fires.
--   2. anon and authenticated lose every privilege on the 28 CleanTrack tables
--      (including MAINTAIN on PostgreSQL 17) and their 4 identity sequences.
--   3. Future tables, sequences and functions created by the role running this
--      migration grant nothing to anon or authenticated. Supabase grants these
--      per schema (public); global grants, if any, are removed as well, since a
--      per-schema REVOKE cannot cancel a global grant.
--   4. Future functions created by that role (in any schema) are not
--      executable by PUBLIC; each needs an explicit GRANT. (PUBLIC's EXECUTE is
--      a global built-in default, so it can only be removed globally.)
--   5. The result is checked at the end: if any browser-role or PUBLIC grant
--      remains on these objects or in these default privileges, the migration
--      fails and changes nothing.
-- What this does NOT change: row level security (stays on every table), the
-- server's access (the owner keeps every privilege), service_role, the
-- schema's USAGE grants, and Supabase-managed objects such as
-- public.rls_auto_enable() and the ensure_rls event trigger.
--
-- On a PostgreSQL server without Supabase's roles (local tests), the parts for
-- anon and authenticated are skipped with a notice.
--
-- Everything is one DO statement, so it applies atomically (all or nothing)
-- even outside a transaction. Running it again changes nothing.

do $$
declare
  browser_role text;
  t text;
  kind text;
  leftover text;
begin
  revoke all on function public.crew_shift_limit() from public;

  foreach browser_role in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = browser_role) then
      raise notice 'role % does not exist here: skipped', browser_role;
      continue;
    end if;

    foreach t in array array[
      'accounts', 'broadcasts', 'collection_feedback', 'collection_records', 'collection_runs', 'crew_members',
      'driver_issues', 'drivers', 'email_log', 'location_history', 'maintenance_records', 'meta', 'notification_reads',
      'notifications', 'report_history', 'reports', 'residents', 'route_schedules', 'route_stops', 'routes',
      'schedule_exceptions', 'schedules', 'schema_migrations', 'settings', 'simulation_state', 'truck_sessions',
      'trucks', 'uploads'
    ] loop
      execute format('revoke all on table public.%I from %I', t, browser_role);
    end loop;

    foreach t in array array['email_log', 'location_history', 'maintenance_records', 'report_history'] loop
      execute format('revoke all on sequence %s from %I', pg_get_serial_sequence(format('public.%I', t), 'id'), browser_role);
    end loop;

    execute format('revoke all on function public.crew_shift_limit() from %I', browser_role);

    foreach kind in array array['tables', 'sequences', 'functions'] loop
      execute format('alter default privileges for role %I in schema public revoke all on %s from %I', current_user, kind, browser_role);
      execute format('alter default privileges for role %I revoke all on %s from %I', current_user, kind, browser_role);
    end loop;
  end loop;

  execute format('alter default privileges for role %I revoke execute on functions from public', current_user);

  -- Check the result. Any grant left to anon, authenticated or PUBLIC aborts
  -- this migration, so nothing is changed.
  select string_agg(distinct format('%s -> %s', o.what, coalesce(r.rolname, 'PUBLIC')), '; ') into leftover
  from (
    select format('%s public.%s', case c.relkind when 'S' then 'sequence' else 'table' end, c.relname) as what, a.grantee
      from pg_class c, aclexplode(c.relacl) a
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'S')
    union all
    select 'function public.crew_shift_limit()', a.grantee
      from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = 'public.crew_shift_limit()'::regprocedure
    union all
    select format('default privileges on %s (%s)',
                  case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' else d.defaclobjtype::text end,
                  coalesce(n.nspname, 'all schemas')), a.grantee
      from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
     where d.defaclrole = to_regrole(current_user) and (d.defaclnamespace = 0 or n.nspname = 'public')
  ) o
  left join pg_roles r on r.oid = o.grantee
  where o.grantee = 0 or r.rolname in ('anon', 'authenticated');

  if not exists (select 1 from pg_default_acl
                  where defaclrole = to_regrole(current_user) and defaclnamespace = 0 and defaclobjtype = 'f') then
    leftover := concat_ws('; ', leftover, 'new functions still executable by PUBLIC (built-in default)');
  end if;

  if leftover is not null then
    raise exception 'Browser-role privileges would remain (%); nothing was changed.', leftover;
  end if;
end;
$$;
