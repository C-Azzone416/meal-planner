// Package handler is the authenticated, mock-only recipe extraction endpoint
// (Preview only, with an explicit owner, flag and shared attempt budget).
package handler

import (
	"net/http"

	"github.com/C-Azzone416/meal-planner/hosted"
)

func Handler(w http.ResponseWriter, r *http.Request) {
	hosted.RequireUser(hosted.RecipeExtractMockHandler()).ServeHTTP(w, r)
}
