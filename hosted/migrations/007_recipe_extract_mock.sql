-- Private Preview only, after 001_recipes.sql. Explicit migration-owner
-- operation, never run by the application. Reapplying cannot refill the budget.
BEGIN;
CREATE TABLE meal_planner.recipe_extract_mock_budget (
 singleton boolean PRIMARY KEY CHECK (singleton),
 used integer NOT NULL CHECK (used BETWEEN 0 AND 3)
);
REVOKE ALL ON meal_planner.recipe_extract_mock_budget FROM PUBLIC;
INSERT INTO meal_planner.recipe_extract_mock_budget (singleton, used) VALUES (true, 0);
COMMIT;
