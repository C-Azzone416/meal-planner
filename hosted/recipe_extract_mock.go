package hosted

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

// Mock-only recipe extraction (#115). This endpoint has no provider or key.
// Only a shared attempt count is persisted. Live access remains gated by #116.
const (
	// RecipeExtractMockFlag must be exactly "1" (alongside VERCEL_ENV=preview).
	RecipeExtractMockFlag = "MEAL_RECIPE_IMPORT_MOCK_ENABLED"
	mockOwnerIssuer       = "MEAL_RECIPE_IMPORT_MOCK_OWNER_ISSUER"
	mockOwnerSubject      = "MEAL_RECIPE_IMPORT_MOCK_OWNER_SUBJECT"

	// RecipeExtractMockFixture is the only text the mock accepts.
	RecipeExtractMockFixture = "Synthetic Test Pancakes\n" +
		"Serves 4. Active 10 minutes, total 20 minutes.\n" +
		"Ingredients:\n- 2 cups flour\n- 1 cup milk\n- 1 egg\n- salt, to taste\n" +
		"Steps:\n1. Whisk the flour, milk and egg.\n2. Cook spoonfuls on a hot pan until golden.\n" +
		"Synthetic fixture for mock testing only."

	maxRecipeExtractBodyBytes   = 64 << 10
	maxRecipeExtractRunes       = 8000
	maxRecipeExtractOutputBytes = 16 << 10
	recipeExtractTimeout        = 5 * time.Second
)

type recipeExtractRequest struct {
	Text string `json:"text"`
}

type recipeExtractIngredient struct {
	Name     string   `json:"name"`
	Quantity *float64 `json:"quantity"`
	Unit     string   `json:"unit"`
	Note     string   `json:"note"`
}

type recipeExtractRecipe struct {
	Title         string                    `json:"title"`
	Servings      int                       `json:"servings"`
	ActiveMinutes int                       `json:"activeMinutes"`
	TotalMinutes  int                       `json:"totalMinutes"`
	Ingredients   []recipeExtractIngredient `json:"ingredients"`
	Steps         []string                  `json:"steps"`
	Notes         []string                  `json:"notes"`
}

// recipeExtractResult mirrors the frontend recipeImport contract plus mock:true.
type recipeExtractResult struct {
	Mock    bool                 `json:"mock"`
	Refusal bool                 `json:"refusal,omitempty"`
	Recipe  *recipeExtractRecipe `json:"recipe,omitempty"`
}

type recipeExtractor func(ctx context.Context, text string) (recipeExtractResult, error)

func mockRecipeExtractor(_ context.Context, text string) (recipeExtractResult, error) {
	if text != RecipeExtractMockFixture {
		return recipeExtractResult{}, errUnrecognizedMockText
	}
	two, one := 2.0, 1.0
	return recipeExtractResult{Mock: true, Recipe: &recipeExtractRecipe{
		Title: "Synthetic Test Pancakes", Servings: 4, ActiveMinutes: 10, TotalMinutes: 20,
		Ingredients: []recipeExtractIngredient{
			{Name: "flour", Quantity: &two, Unit: "cups"},
			{Name: "milk", Quantity: &one, Unit: "cup"},
			{Name: "egg", Quantity: &one},
			{Name: "salt", Note: "to taste"},
		},
		Steps: []string{"Whisk the flour, milk and egg.", "Cook spoonfuls on a hot pan until golden."},
		Notes: []string{"MOCK RESULT: no live provider was used. This is a fixed synthetic fixture; review every field."},
	}}, nil
}

type recipeExtractError string

func (e recipeExtractError) Error() string { return string(e) }

const errUnrecognizedMockText = recipeExtractError("unrecognized mock text")

// RecipeExtractMockHandler wraps the authenticated mock. It must be used behind
// RequireUser; it also refuses a request without a verified identity.
func RecipeExtractMockHandler() http.Handler {
	return recipeExtractHandler(os.Getenv, reserveMockAttempt, mockRecipeExtractor, recipeExtractTimeout)
}

type mockReservation func(context.Context) (bool, error)

func recipeExtractHandler(getenv func(string) string, reserve mockReservation, extract recipeExtractor, timeout time.Duration) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		fail := func(status int, code string) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]any{"mock": true, "error": code})
		}
		id, ok := UserFromContext(r.Context())
		if !ok || id.Issuer == "" || id.Subject == "" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		issuer, subject := getenv(mockOwnerIssuer), getenv(mockOwnerSubject)
		if getenv("VERCEL_ENV") != "preview" || getenv(RecipeExtractMockFlag) != "1" ||
			issuer == "" || subject == "" || strings.TrimSpace(issuer) != issuer || strings.TrimSpace(subject) != subject {
			fail(http.StatusNotFound, "mock_disabled")
			return
		}
		// Use the same verified identity pair that owns recipes. Neither browser
		// input nor membership of the application's email list confers ownership.
		if id.Issuer != issuer || id.Subject != subject {
			fail(http.StatusForbidden, "mock_forbidden")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			fail(http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		if media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || media != "application/json" {
			fail(http.StatusUnsupportedMediaType, "unsupported_media_type")
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRecipeExtractBodyBytes))
		if err != nil {
			fail(http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		var req recipeExtractRequest
		dec := json.NewDecoder(strings.NewReader(string(raw)))
		dec.DisallowUnknownFields()
		if dec.Decode(&req) != nil || strings.TrimSpace(req.Text) == "" {
			fail(http.StatusBadRequest, "invalid_request")
			return
		}
		if dec.Decode(new(any)) != io.EOF {
			fail(http.StatusBadRequest, "invalid_request")
			return
		}
		if utf8.RuneCountInString(req.Text) > maxRecipeExtractRunes {
			fail(http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		if req.Text != RecipeExtractMockFixture {
			fail(http.StatusUnprocessableEntity, "unrecognized_mock_text")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		if reserve == nil {
			fail(http.StatusServiceUnavailable, "mock_unavailable")
			return
		}
		allowed, err := reserve(ctx)
		if err != nil || ctx.Err() != nil {
			fail(http.StatusServiceUnavailable, "mock_unavailable")
			return
		}
		if !allowed {
			fail(http.StatusTooManyRequests, "mock_exhausted")
			return
		}
		type outcome struct {
			res recipeExtractResult
			err error
		}
		done := make(chan outcome, 1)
		go func() { res, err := extract(ctx, req.Text); done <- outcome{res, err} }()
		var out outcome
		select {
		case out = <-done:
		case <-ctx.Done():
			fail(http.StatusGatewayTimeout, "timeout")
			return
		}
		if out.err == errUnrecognizedMockText {
			fail(http.StatusUnprocessableEntity, "unrecognized_mock_text")
			return
		}
		body, err := json.Marshal(out.res)
		if out.err != nil || err != nil || len(body) > maxRecipeExtractOutputBytes || !out.res.Mock || (!out.res.Refusal && out.res.Recipe == nil) {
			fail(http.StatusBadGateway, "extraction_failed")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	})
}
