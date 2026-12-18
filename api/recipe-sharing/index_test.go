package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHandlerFailsClosedWithoutAuthConfiguration(t *testing.T) {
	t.Setenv("NEON_AUTH_BASE_URL", "")
	t.Setenv("AUTH_ALLOWED_EMAIL", "")
	t.Setenv("MEAL_FAMILY_SHARING_ENABLED", "true")
	rec := httptest.NewRecorder()
	Handler(rec, httptest.NewRequest(http.MethodPut, "/api/recipe-sharing?id=x", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatal(rec.Code)
	}
}

func TestHandlerSignedOutIsDeniedWithGateOff(t *testing.T) {
	t.Setenv("MEAL_FAMILY_SHARING_ENABLED", "")
	rec := httptest.NewRecorder()
	Handler(rec, httptest.NewRequest(http.MethodGet, "/api/recipe-sharing", nil))
	if rec.Code == http.StatusOK {
		t.Fatal(rec.Code)
	}
}
