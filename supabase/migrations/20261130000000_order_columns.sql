-- Stable display order for trucks and routes (same change as SQLite
-- migration 011_order_columns.sql). PostgreSQL has no rowid, so the order the
-- app shows trucks and routes in is stored in `seq`. Rows that already exist
-- get 0, 1, 2, ... by id (byte order). No data is deleted.
-- Applied only by `npm run db:migrate`; the server never runs it by itself.
alter table trucks add column if not exists seq integer not null default 0;
alter table routes add column if not exists seq integer not null default 0;

update trucks t set seq = o.n
  from (select id, (row_number() over (order by id collate "C")) - 1 as n from trucks) o
  where t.id = o.id;
update routes r set seq = o.n
  from (select id, (row_number() over (order by id collate "C")) - 1 as n from routes) o
  where r.id = o.id;
