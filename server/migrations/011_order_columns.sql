-- Stable display order for trucks and routes (S1, PostgreSQL support).
-- Until now their order came from SQLite's hidden rowid (the order rows were
-- saved in), which PostgreSQL does not have. `seq` stores that order
-- explicitly; the server saves it with every truck and route.
-- Existing rows get 0, 1, 2, ... in their current (rowid) order, so nothing
-- moves on screen. Runs once (recorded in schema_migrations); no data is
-- deleted.
ALTER TABLE trucks ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE routes ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
UPDATE trucks SET seq = (SELECT COUNT(*) FROM trucks t WHERE t.rowid < trucks.rowid);
UPDATE routes SET seq = (SELECT COUNT(*) FROM routes r WHERE r.rowid < routes.rowid);
