// Package handler is the default-off Family sharing API for saved recipes.
package handler

import (
	"context"
	"net/http"
	"os"
	"sync"

	"github.com/C-Azzone416/meal-planner/hosted"
)

var storeOnce sync.Once
var shareStore hosted.FamilyShareRepository

func Handler(w http.ResponseWriter, r *http.Request) {
	cfg := hosted.OSFamilySharingConfig()
	hosted.RequireUser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.Enabled {
			storeOnce.Do(func() {
				store, err := hosted.OpenRecipeStore(context.Background(), os.Getenv("MEAL_RECIPES_DATABASE_URL"))
				if err == nil {
					shareStore = store
				}
			})
		}
		hosted.FamilySharingHandler(shareStore, cfg).ServeHTTP(w, r)
	})).ServeHTTP(w, r)
}
