-- Private Preview only. Numbered after 008_recipe_family_sharing.sql; needs the meal_planner schema and
-- schema_migrations ledger from 001_recipes.sql. Explicit migration-owner operation, never run by the application,
-- and not applied by any workflow. Reapplying cannot refill the budget: CREATE TABLE aborts the transaction.
-- Creates only meal_planner.recipe_extract_mock_budget and one ledger row. It grants nothing to any role.
BEGIN;
CREATE TABLE meal_planner.recipe_extract_mock_budget (
 singleton boolean PRIMARY KEY CHECK (singleton),
 used integer NOT NULL CHECK (used BETWEEN 0 AND 3)
);
REVOKE ALL ON meal_planner.recipe_extract_mock_budget FROM PUBLIC;
INSERT INTO meal_planner.recipe_extract_mock_budget (singleton, used) VALUES (true, 0);
INSERT INTO meal_planner.schema_migrations (version) VALUES (9);
COMMIT;
