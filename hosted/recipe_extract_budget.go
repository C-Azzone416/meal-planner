package hosted

import (
	"context"
	"errors"
	"os"
	"sync"
)

// A single fixed allowance for the private mock exercise, across all Preview
// instances sharing this database. No time-based refill or in-process fallback.
const mockAttemptLimit = 3

// Open the bounded pool only after the verified owner submits the exact fixture.
var mockBudgetStore = sync.OnceValues(func() (*PostgresRecipeStore, error) {
	return OpenRecipeStore(context.Background(), os.Getenv("MEAL_RECIPES_DATABASE_URL"))
})

func reserveMockAttempt(ctx context.Context) (bool, error) {
	store, err := mockBudgetStore()
	if err != nil {
		return false, err
	}
	return store.reserveMockAttempt(ctx)
}

func (s *PostgresRecipeStore) reserveMockAttempt(ctx context.Context) (bool, error) {
	tx, err := s.beginRecipeTx(ctx, false)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	// Lock the singleton until commit. A missing row or an uncertain commit
	// must never authorize an extraction. Failed extractions still cost a slot.
	var used int
	if err := tx.QueryRowContext(ctx, `SELECT used FROM meal_planner.recipe_extract_mock_budget
		WHERE singleton FOR UPDATE`).Scan(&used); err != nil {
		return false, err
	}
	if used == mockAttemptLimit {
		return false, nil
	}
	if used < 0 || used > mockAttemptLimit {
		return false, errors.New("invalid mock budget")
	}
	var next int
	if err := tx.QueryRowContext(ctx, `UPDATE meal_planner.recipe_extract_mock_budget
		SET used = used + 1 WHERE singleton AND used < $1 RETURNING used`, mockAttemptLimit).Scan(&next); err != nil {
		return false, err
	}
	if next != used+1 {
		return false, errors.New("invalid mock reservation")
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}
