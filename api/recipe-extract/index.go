// Package handler is the authenticated, mock-only recipe extraction endpoint
// (Preview + explicit server flag only; no provider, keys, storage or network).
package handler

import (
	"net/http"

	"github.com/C-Azzone416/meal-planner/hosted"
)

func Handler(w http.ResponseWriter, r *http.Request) {
	hosted.RequireUser(hosted.RecipeExtractMockHandler()).ServeHTTP(w, r)
}
