//go:build integration

package hosted

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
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
	f := newBearerFixture(t)
	cfg := f.config()
	cfg.AllowedEmail = ""
	cfg.AllowedEmailsJSON = membershipJSON(testAllowedEmail, testOtherEmail)
	owner := f.token(t, f.claims())
	var calls atomic.Int32
	handler := func(s *PostgresRecipeStore) http.Handler {
		return RequireUserWithConfig(cfg, recipeExtractHandler(previewEnv, s.reserveMockAttempt, countedMock(&calls), recipeExtractTimeout))
	}
	body := fixtureBody(t, RecipeExtractMockFixture)
	request := func(h http.Handler, token string) int {
		req := httptest.NewRequest(http.MethodPost, "/api/recipe-extract", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	post := func(h http.Handler) int { return request(h, owner) }
	if status := post(handler(store)); status != 503 || calls.Load() != 0 {
		t.Fatalf("missing migration: status %d, calls %d", status, calls.Load())
	}
	migration, err := os.ReadFile("migrations/009_recipe_extract_mock.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec(string(migration)); err != nil {
		t.Fatal(err)
	}

	// An allowlisted non-owner, an unlisted identity and no session must
	// leave all three reservations available to the verified fixture owner.
	member := f.claims()
	member["email"], member["sub"] = testOtherEmail, "another-user"
	unlisted := f.claims()
	unlisted["email"], unlisted["sub"] = "unlisted@example.invalid", "unlisted-user"
	for _, tc := range []struct {
		name, token string
		status      int
	}{
		{"signed out", "", http.StatusUnauthorized},
		{"unlisted", f.token(t, unlisted), http.StatusUnauthorized},
		{"allowlisted non-owner", f.token(t, member), http.StatusForbidden},
	} {
		if status := request(handler(store), tc.token); status != tc.status || calls.Load() != 0 {
			t.Fatalf("%s: status %d, calls %d", tc.name, status, calls.Load())
		}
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
