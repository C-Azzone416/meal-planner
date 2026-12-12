//go:build integration

package hosted

import (
	"database/sql"
	"net/http"
	"os"
	"sync/atomic"
	"testing"
)

func TestRecipeExtractSharedPostgresBudget(t *testing.T) {
	store, dsn := recipeTestDatabase(t)
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(4)
	other := NewPostgresRecipeStore(db)
	var calls atomic.Int32
	handler := func(s *PostgresRecipeStore) http.Handler {
		return recipeExtractHandler(previewEnv, s.reserveMockAttempt, countedMock(&calls), recipeExtractTimeout)
	}
	body := fixtureBody(t, RecipeExtractMockFixture)
	post := func(h http.Handler) int {
		return extractCall(t, h, "POST", "application/json", body, true).Code
	}
	if status := post(handler(store)); status != 503 || calls.Load() != 0 {
		t.Fatalf("missing migration: status %d, calls %d", status, calls.Load())
	}
	migration, err := os.ReadFile("migrations/007_recipe_extract_mock.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec(string(migration)); err != nil {
		t.Fatal(err)
	}

	// Concurrent requests hit independent handler instances and connection pools.
	handlers := []http.Handler{handler(store), handler(other)}
	const requests = 20
	start := make(chan struct{})
	results := make(chan int, requests)
	for i := range requests {
		go func() {
			<-start
			results <- post(handlers[i%len(handlers)])
		}()
	}
	close(start)
	counts := map[int]int{}
	for range requests {
		counts[<-results]++
	}
	if counts[200] != 3 || counts[429] != requests-3 || calls.Load() != 3 {
		t.Fatalf("statuses %v, mock calls %d", counts, calls.Load())
	}
	if status := post(handler(other)); status != 429 || calls.Load() != 3 {
		t.Fatalf("fresh handler: status %d, calls %d", status, calls.Load())
	}
	var used, recipes, creates, updates int
	if err := db.QueryRow(`SELECT used, (SELECT count(*) FROM meal_planner.recipes),
		(SELECT count(*) FROM meal_planner.recipe_creates), (SELECT count(*) FROM meal_planner.recipe_updates)
		FROM meal_planner.recipe_extract_mock_budget WHERE singleton`).Scan(&used, &recipes, &creates, &updates); err != nil {
		t.Fatal(err)
	}
	if used != 3 || recipes+creates+updates != 0 {
		t.Fatalf("attempts %d, recipes %d, create receipts %d, update receipts %d", used, recipes, creates, updates)
	}
	if _, err := db.Exec(`DELETE FROM meal_planner.recipe_extract_mock_budget`); err != nil {
		t.Fatal(err)
	}
	if status := post(handler(store)); status != 503 || calls.Load() != 3 {
		t.Fatalf("missing counter: status %d, calls %d", status, calls.Load())
	}
}
