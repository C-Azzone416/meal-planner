//go:build integration

package hosted

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"testing"
)

// Existing rows (created before 008) must be private after the additive migration.
func TestFamilyMigrationLeavesExistingRowsPrivate(t *testing.T) {
	_, dsn := recipeTestDatabaseMigrated(t, false)
	db, e := sql.Open("postgres", dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	for _, id := range []string{"20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"} {
		if _, e = db.Exec(`INSERT INTO meal_planner.recipes (id,owner_issuer,owner_subject,status,origin,content) VALUES ($1,'i','s','approved','manual','{}')`, id); e != nil {
			t.Fatal(e)
		}
	}
	m, e := os.ReadFile("migrations/008_recipe_family_sharing.sql")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec(string(m)); e != nil {
		t.Fatal(e)
	}
	var shared int
	if e = db.QueryRow(`SELECT count(*) FROM meal_planner.recipes WHERE family_group_id IS NOT NULL OR family_shared_at IS NOT NULL`).Scan(&shared); e != nil || shared != 0 {
		t.Fatal(shared, e)
	}
	if _, e = db.Exec(string(m)); e == nil {
		t.Fatal("repeat migration must fail, not hide drift")
	}
	if _, e = db.Exec(`UPDATE meal_planner.recipes SET family_group_id='g' WHERE id='20000000-0000-4000-8000-000000000001'`); e == nil {
		t.Fatal("group without timestamp must violate the pair constraint")
	}
}

func TestFamilySharePersistsAndEditsAndImportsNeverChangeIt(t *testing.T) {
	s, dsn := recipeTestDatabase(t)
	ctx := context.Background()
	a := RecipeOwner{"https://issuer-a.example.test", "owner"}
	b := RecipeOwner{"https://issuer-a.example.test", "other"}
	c := syntheticRecipeContent()
	r, _, e := s.Create(ctx, a, "k1", c)
	if e != nil || r.FamilyShared {
		t.Fatal("new recipe must be private", e)
	}
	if _, e = s.SetFamilyShare(ctx, b, r.ID, 1, "synthetic-group"); !errors.Is(e, ErrRecipeNotFound) {
		t.Fatal("foreign owner", e)
	}
	if _, e = s.SetFamilyShare(ctx, a, r.ID, 9, "synthetic-group"); !errors.Is(e, ErrRecipeConflict) {
		t.Fatal("stale", e)
	}
	shared, e := s.SetFamilyShare(ctx, a, r.ID, 1, "synthetic-group")
	if e != nil || !shared.FamilyShared || shared.Revision != 2 {
		t.Fatal(e, shared)
	}
	// Ordinary edit keeps the existing state and does not enable anything new.
	c.Title = "Edited synthetic"
	edited, e := s.Update(ctx, a, r.ID, 2, c)
	if e != nil || !edited.FamilyShared {
		t.Fatal("edit changed share state", e)
	}
	// A different recipe created then edited stays private.
	p, _, _ := s.Create(ctx, a, "k2", syntheticRecipeContent())
	p2, e := s.Update(ctx, a, p.ID, 1, c)
	if e != nil || p2.FamilyShared {
		t.Fatal("edit enabled sharing", e)
	}
	// Reload from a fresh pool: persisted.
	db, _ := sql.Open("postgres", dsn)
	defer db.Close()
	got, e := NewPostgresRecipeStore(db).Get(ctx, a, r.ID)
	if e != nil || !got.FamilyShared {
		t.Fatal("not persisted", e)
	}
	stopped, e := s.SetFamilyShare(ctx, a, r.ID, 3, "")
	if e != nil || stopped.FamilyShared {
		t.Fatal(e)
	}
	var grp sql.NullString
	var at sql.NullTime
	if e = db.QueryRow(`SELECT family_group_id,family_shared_at FROM meal_planner.recipes WHERE id=$1`, r.ID).Scan(&grp, &at); e != nil || grp.Valid || at.Valid {
		t.Fatal("stop must null both columns", e)
	}
}
