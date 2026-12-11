package hosted

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func previewEnv(k string) string {
	return map[string]string{"VERCEL_ENV": "preview", RecipeExtractMockFlag: "1"}[k]
}

func extractCall(t *testing.T, h http.Handler, method, ctype, body string, identified bool) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "/api/recipe-extract", strings.NewReader(body))
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	if identified {
		req = req.WithContext(context.WithValue(req.Context(), bearerContextKey{}, UserIdentity{Issuer: testIssuer, Subject: "account-a"}))
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func fixtureBody(t *testing.T, text string) string {
	b, err := json.Marshal(map[string]string{"text": text})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestRecipeExtractMockReturnsFaithfulFixtureOnly(t *testing.T) {
	h := recipeExtractHandler(previewEnv, mockRecipeExtractor, time.Second)
	rec := extractCall(t, h, "POST", "application/json; charset=utf-8", fixtureBody(t, RecipeExtractMockFixture), true)
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	var got struct {
		Mock   bool                `json:"mock"`
		Recipe recipeExtractRecipe `json:"recipe"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || !got.Mock {
		t.Fatal(err, rec.Body.String())
	}
	r := got.Recipe
	if r.Title != "Synthetic Test Pancakes" || r.Servings != 4 || r.ActiveMinutes != 10 || r.TotalMinutes != 20 || len(r.Ingredients) != 4 || len(r.Steps) != 2 {
		t.Fatalf("%+v", r)
	}
	if r.Ingredients[0].Name != "flour" || *r.Ingredients[0].Quantity != 2 || r.Ingredients[3].Quantity != nil || r.Ingredients[3].Note != "to taste" {
		t.Fatalf("%+v", r.Ingredients)
	}
	if len(r.Notes) != 1 || !strings.Contains(r.Notes[0], "no live provider was used") {
		t.Fatal(r.Notes)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("cacheable")
	}
	// Arbitrary and near-miss text is rejected, never answered with a canned result.
	for _, text := range []string{"Grandma's real lasagna", RecipeExtractMockFixture + " ", strings.ToUpper(RecipeExtractMockFixture)} {
		if rec := extractCall(t, h, "POST", "application/json", fixtureBody(t, text), true); rec.Code != 422 || strings.Contains(rec.Body.String(), "recipe") {
			t.Fatal(rec.Code, rec.Body.String())
		}
	}
}

func TestRecipeExtractMockFailsClosed(t *testing.T) {
	env := func(vercel, flag string) func(string) string {
		return func(k string) string {
			return map[string]string{"VERCEL_ENV": vercel, RecipeExtractMockFlag: flag}[k]
		}
	}
	good := fixtureBody(t, RecipeExtractMockFixture)
	calls := 0
	spy := func(ctx context.Context, text string) (recipeExtractResult, error) {
		calls++
		return mockRecipeExtractor(ctx, text)
	}
	cases := []struct {
		name       string
		env        func(string) string
		method     string
		ctype      string
		body       string
		identified bool
		want       int
	}{
		{"no identity", previewEnv, "POST", "application/json", good, false, 401},
		{"flag missing", env("preview", ""), "POST", "application/json", good, true, 404},
		{"flag false", env("preview", "true"), "POST", "application/json", good, true, 404},
		{"production with flag", env("production", "1"), "POST", "application/json", good, true, 404},
		{"unset environment", env("", "1"), "POST", "application/json", good, true, 404},
		{"GET", previewEnv, "GET", "", "", true, 405},
		{"bad mime", previewEnv, "POST", "text/plain", good, true, 415},
		{"no mime", previewEnv, "POST", "", good, true, 415},
		{"bad json", previewEnv, "POST", "application/json", "{", true, 400},
		{"empty text", previewEnv, "POST", "application/json", `{"text":"  "}`, true, 400},
		{"unknown field", previewEnv, "POST", "application/json", `{"text":"x","provider":"openai"}`, true, 400},
		{"trailing data", previewEnv, "POST", "application/json", good + good, true, 400},
		{"trailing brace", previewEnv, "POST", "application/json", good + "}", true, 400},
		{"trailing bracket", previewEnv, "POST", "application/json", good + "]", true, 400},
		{"too many runes", previewEnv, "POST", "application/json", fixtureBody(t, strings.Repeat("é", maxRecipeExtractRunes+1)), true, 413},
		{"too many bytes", previewEnv, "POST", "application/json", fixtureBody(t, strings.Repeat("a", maxRecipeExtractBodyBytes)), true, 413},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := extractCall(t, recipeExtractHandler(c.env, spy, time.Second), c.method, c.ctype, c.body, c.identified)
			if rec.Code != c.want {
				t.Fatal(rec.Code, rec.Body.String())
			}
		})
	}
	if calls != 0 {
		t.Fatalf("extractor ran %d times for rejected requests", calls)
	}
}

func TestRecipeExtractMockInjectedFailures(t *testing.T) {
	text := fixtureBody(t, RecipeExtractMockFixture)
	run := func(fn recipeExtractor, timeout time.Duration) *httptest.ResponseRecorder {
		return extractCall(t, recipeExtractHandler(previewEnv, fn, timeout), "POST", "application/json", text, true)
	}
	if rec := run(func(context.Context, string) (recipeExtractResult, error) {
		return recipeExtractResult{Mock: true, Refusal: true}, nil
	}, time.Second); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"refusal":true`) {
		t.Fatal(rec.Code, rec.Body.String())
	}
	if rec := run(func(context.Context, string) (recipeExtractResult, error) {
		return recipeExtractResult{Mock: true, Refusal: true, Recipe: &recipeExtractRecipe{Notes: []string{strings.Repeat("x", maxRecipeExtractOutputBytes)}}}, nil
	}, time.Second); rec.Code != 502 {
		t.Fatal("oversize output", rec.Code)
	}
	if rec := run(func(context.Context, string) (recipeExtractResult, error) {
		return recipeExtractResult{}, context.Canceled
	}, time.Second); rec.Code != 502 {
		t.Fatal("error", rec.Code)
	}
	if rec := run(func(context.Context, string) (recipeExtractResult, error) {
		return recipeExtractResult{Refusal: true}, nil
	}, time.Second); rec.Code != 502 {
		t.Fatal("non-mock result", rec.Code)
	}
	if rec := run(func(context.Context, string) (recipeExtractResult, error) {
		return recipeExtractResult{Mock: true}, nil
	}, time.Second); rec.Code != 502 {
		t.Fatal("empty result", rec.Code)
	}
	if rec := run(func(ctx context.Context, _ string) (recipeExtractResult, error) {
		<-ctx.Done()
		return recipeExtractResult{}, ctx.Err()
	}, 20*time.Millisecond); rec.Code != 504 {
		t.Fatal("timeout", rec.Code)
	}
}

func TestRecipeExtractMockRequiresBearerBeforeHandler(t *testing.T) {
	f := newBearerFixture(t)
	h := RequireUserWithConfig(f.config(), recipeExtractHandler(previewEnv, mockRecipeExtractor, time.Second))
	req := httptest.NewRequest("POST", "/api/recipe-extract", strings.NewReader(fixtureBody(t, RecipeExtractMockFixture)))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 401 {
		t.Fatal(rec.Code)
	}
	req = httptest.NewRequest("POST", "/api/recipe-extract", strings.NewReader(fixtureBody(t, RecipeExtractMockFixture)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+f.token(t, f.claims()))
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
}
