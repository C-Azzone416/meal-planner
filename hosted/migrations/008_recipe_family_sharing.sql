-- Additive, reviewed migration-owner operation only. Never run at startup.
-- Requires 001_recipes.sql. Run: psql -X -v ON_ERROR_STOP=1 -f hosted/migrations/008_recipe_family_sharing.sql
-- Adds a nullable Family group binding. NULL means PRIVATE, which is the state of
-- every existing row, every new row and every imported row. No default, no backfill,
-- no UPDATE or DELETE of existing data. The runtime role keeps its existing table
-- UPDATE grant; no new grants are required. The feature gate stays closed in app config.
BEGIN;
ALTER TABLE meal_planner.recipes ADD COLUMN family_group_id text
 CHECK (family_group_id IS NULL OR length(family_group_id) BETWEEN 1 AND 200);
ALTER TABLE meal_planner.recipes ADD COLUMN family_shared_at timestamptz;
ALTER TABLE meal_planner.recipes ADD CONSTRAINT recipes_family_share_pair
 CHECK ((family_group_id IS NULL) = (family_shared_at IS NULL));
INSERT INTO meal_planner.schema_migrations (version) VALUES (8);
COMMIT;
