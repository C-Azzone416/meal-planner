package hosted

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
)

// Synthetic identities only.
var (
	famOwner    = RecipeOwner{Issuer: testIssuer, Subject: "account-a"}
	famOther    = RecipeOwner{Issuer: testIssuer, Subject: "account-b"}
	famNotAllow = RecipeOwner{Issuer: testIssuer, Subject: "account-c"}
)

const famGroup = "synthetic-family-group-1"

type famRepo struct {
	owner    RecipeOwner
	revision int64
	group    string
	content  string
	calls    int
	lastGrp  string
}

func (r *famRepo) SetFamilyShare(_ context.Context, o RecipeOwner, id string, expected int64, group string) (RecipeEnvelope, error) {
	r.calls++
	r.lastGrp = group
	if o != r.owner || id != recipeTestID {
		return RecipeEnvelope{}, ErrRecipeNotFound
	}
	if expected != r.revision {
		return RecipeEnvelope{}, ErrRecipeConflict
	}
	r.group = group
	r.revision++
	return RecipeEnvelope{ID: id, Revision: r.revision, Status: "approved", Origin: "manual", FamilyShared: group != ""}, nil
}

func famConfig() FamilySharingConfig {
	return FamilySharingConfig{Enabled: true, Publishers: map[RecipeOwner]bool{famOwner: true, famOther: true}, GroupID: famGroup}
}

func famDo(t *testing.T, repo FamilyShareRepository, cfg FamilySharingConfig, who *RecipeOwner, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if who != nil {
		req = req.WithContext(context.WithValue(req.Context(), bearerContextKey{}, UserIdentity{Issuer: who.Issuer, Subject: who.Subject}))
	}
	rec := httptest.NewRecorder()
	FamilySharingHandler(repo, cfg).ServeHTTP(rec, req)
	return rec
}

func famPut(t *testing.T, repo FamilyShareRepository, cfg FamilySharingConfig, who *RecipeOwner, shared bool, rev int) *httptest.ResponseRecorder {
	b, _ := json.Marshal(map[string]any{"shared": shared, "expectedRevision": rev})
	return famDo(t, repo, cfg, who, "PUT", "/api/recipe-sharing?id="+recipeTestID, string(b))
}

func TestFamilyShareOwnerSharesAndStops(t *testing.T) {
	repo := &famRepo{owner: famOwner, revision: 1}
	rec := famPut(t, repo, famConfig(), &famOwner, true, 1)
	if rec.Code != 200 || repo.group != famGroup || !strings.Contains(rec.Body.String(), `"familyShared":true`) {
		t.Fatal(rec.Code, rec.Body.String(), repo.group)
	}
	rec = famPut(t, repo, famConfig(), &famOwner, false, 2)
	if rec.Code != 200 || repo.group != "" || strings.Contains(rec.Body.String(), "familyShared") {
		t.Fatal(rec.Code, rec.Body.String())
	}
}

func TestFamilyShareDeniesSignedOutUnrelatedAndNonAllowlisted(t *testing.T) {
	repo := &famRepo{owner: famOwner, revision: 1}
	if rec := famPut(t, repo, famConfig(), nil, true, 1); rec.Code != 401 || repo.calls != 0 {
		t.Fatal("signed out", rec.Code)
	}
	// Allowlisted but not the owner: same 404 as a missing recipe, nothing changes.
	if rec := famPut(t, repo, famConfig(), &famOther, true, 1); rec.Code != 404 || repo.group != "" {
		t.Fatal("unrelated user", rec.Code)
	}
	// Owner but not allowlisted: denied before the repository is touched.
	repo2 := &famRepo{owner: famNotAllow, revision: 1}
	if rec := famPut(t, repo2, famConfig(), &famNotAllow, true, 1); rec.Code != 403 || repo2.calls != 0 || repo2.group != "" {
		t.Fatal("non-allowlisted owner", rec.Code)
	}
	// Same subject under another issuer is a different identity.
	other := RecipeOwner{Issuer: "https://other-issuer.example.test", Subject: famOwner.Subject}
	repo3 := &famRepo{owner: other, revision: 1}
	if rec := famPut(t, repo3, famConfig(), &other, true, 1); rec.Code != 403 || repo3.calls != 0 {
		t.Fatal("cross-issuer", rec.Code)
	}
}

func TestFamilyShareWithdrawWorksForRemovedPublisher(t *testing.T) {
	repo := &famRepo{owner: famNotAllow, revision: 3, group: famGroup}
	if rec := famPut(t, repo, famConfig(), &famNotAllow, false, 3); rec.Code != 200 || repo.group != "" {
		t.Fatal(rec.Code)
	}
}

func TestFamilyShareWrongOrUnconfiguredGroupFailsClosed(t *testing.T) {
	for name, group := range map[string]string{"empty": "", "spaces": "bad group", "slash": "a/b", "long": strings.Repeat("a", 201), "leading": "-x"} {
		repo := &famRepo{owner: famOwner, revision: 1}
		cfg := famConfig()
		cfg.GroupID = group
		if rec := famPut(t, repo, cfg, &famOwner, true, 1); rec.Code != 503 || repo.calls != 0 || repo.group != "" {
			t.Fatal(name, rec.Code)
		}
	}
	repo := &famRepo{owner: famOwner, revision: 1}
	cfg := famConfig()
	cfg.Publishers = nil
	if rec := famPut(t, repo, cfg, &famOwner, true, 1); rec.Code != 503 || repo.calls != 0 {
		t.Fatal("empty allowlist", rec.Code)
	}
}

func TestFamilyShareGroupComesOnlyFromServerConfig(t *testing.T) {
	repo := &famRepo{owner: famOwner, revision: 1}
	body := `{"shared":true,"expectedRevision":1,"groupId":"attacker-group"}`
	if rec := famDo(t, repo, famConfig(), &famOwner, "PUT", "/api/recipe-sharing?id="+recipeTestID, body); rec.Code != 400 || repo.calls != 0 {
		t.Fatal("body group accepted", rec.Code)
	}
	if rec := famDo(t, repo, famConfig(), &famOwner, "PUT", "/api/recipe-sharing?id="+recipeTestID+"&group=attacker-group", `{"shared":true,"expectedRevision":1}`); rec.Code != 400 || repo.calls != 0 {
		t.Fatal("query group accepted", rec.Code)
	}
	if rec := famPut(t, repo, famConfig(), &famOwner, true, 1); rec.Code != 200 || repo.lastGrp != famGroup {
		t.Fatal(rec.Code, repo.lastGrp)
	}
}

func TestFamilyShareStaleEditFailsClosed(t *testing.T) {
	repo := &famRepo{owner: famOwner, revision: 5}
	if rec := famPut(t, repo, famConfig(), &famOwner, true, 4); rec.Code != 409 || repo.group != "" || repo.revision != 5 {
		t.Fatal(rec.Code)
	}
}

func TestFamilyShareDefaultOffGateBlocksAPI(t *testing.T) {
	repo := &famRepo{owner: famOwner, revision: 1}
	zero := FamilySharingConfig{}
	if rec := famPut(t, repo, zero, &famOwner, true, 1); rec.Code != 404 || repo.calls != 0 {
		t.Fatal(rec.Code)
	}
	if rec := famDo(t, repo, zero, &famOwner, "GET", "/api/recipe-sharing", ""); rec.Code != 404 {
		t.Fatal(rec.Code)
	}
	// Even an allowlist and group do not enable it without the explicit gate.
	cfg := famConfig()
	cfg.Enabled = false
	if rec := famPut(t, repo, cfg, &famOwner, true, 1); rec.Code != 404 || repo.calls != 0 {
		t.Fatal(rec.Code)
	}
	// Signed-out stays 401 and never reveals whether the gate is on.
	if rec := famPut(t, repo, zero, nil, true, 1); rec.Code != 401 {
		t.Fatal(rec.Code)
	}
}

func TestFamilySharingConfigDefaultsOff(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if LoadFamilySharingConfig(env(nil)).Enabled {
		t.Fatal("must default off")
	}
	for _, v := range []string{"", "1", "TRUE", "yes", "True", " true"} {
		if LoadFamilySharingConfig(env(map[string]string{EnvFamilySharingEnabled: v})).Enabled {
			t.Fatal("gate accepted", v)
		}
	}
	good := map[string]string{EnvFamilySharingEnabled: "true", EnvFamilySharingGroup: famGroup,
		EnvFamilySharingPublishers: `[{"issuer":"` + testIssuer + `","subject":"account-a"}]`}
	cfg := LoadFamilySharingConfig(env(good))
	if !cfg.ready() || !cfg.Publishers[famOwner] || cfg.Publishers[famOther] {
		t.Fatal("good config")
	}
	for name, mutate := range map[string]func(map[string]string){
		"no group":      func(m map[string]string) { delete(m, EnvFamilySharingGroup) },
		"bad group":     func(m map[string]string) { m[EnvFamilySharingGroup] = "a b" },
		"no publishers": func(m map[string]string) { delete(m, EnvFamilySharingPublishers) },
		"bad json":      func(m map[string]string) { m[EnvFamilySharingPublishers] = `["x"]` },
		"unknown field": func(m map[string]string) {
			m[EnvFamilySharingPublishers] = `[{"issuer":"i","subject":"s","email":"e"}]`
		},
		"empty subject": func(m map[string]string) { m[EnvFamilySharingPublishers] = `[{"issuer":"i","subject":""}]` },
	} {
		m := map[string]string{}
		for k, v := range good {
			m[k] = v
		}
		mutate(m)
		if LoadFamilySharingConfig(env(m)).ready() {
			t.Fatal("ready despite", name)
		}
	}
}

func TestFamilyShareEligibilityProbe(t *testing.T) {
	repo := &famRepo{}
	rec := famDo(t, repo, famConfig(), &famOwner, "GET", "/api/recipe-sharing", "")
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"eligible":true}` {
		t.Fatal(rec.Code, rec.Body.String())
	}
	rec = famDo(t, repo, famConfig(), &famNotAllow, "GET", "/api/recipe-sharing", "")
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"eligible":false}` {
		t.Fatal(rec.Code, rec.Body.String())
	}
	bad := famConfig()
	bad.GroupID = ""
	if rec = famDo(t, repo, bad, &famOwner, "GET", "/api/recipe-sharing", ""); rec.Code != 503 {
		t.Fatal(rec.Code)
	}
}

func TestFamilyShareRejectsMalformedRequests(t *testing.T) {
	repo := &famRepo{owner: famOwner, revision: 1}
	path := "/api/recipe-sharing?id=" + recipeTestID
	for name, body := range map[string]string{
		"missing shared":   `{"expectedRevision":1}`,
		"missing revision": `{"shared":true}`,
		"string shared":    `{"shared":"true","expectedRevision":1}`,
		"null shared":      `{"shared":null,"expectedRevision":1}`,
		"zero revision":    `{"shared":true,"expectedRevision":0}`,
		"duplicate key":    `{"shared":true,"shared":false,"expectedRevision":1}`,
		"trailing":         `{"shared":true,"expectedRevision":1}{}`,
	} {
		if rec := famDo(t, repo, famConfig(), &famOwner, "PUT", path, body); rec.Code != 400 || repo.calls != 0 {
			t.Fatal(name, rec.Code)
		}
	}
	for _, p := range []string{"/api/recipe-sharing", "/api/recipe-sharing?id=not-a-uuid", "/api/recipe-sharing?id=" + recipeTestID + "&id=" + recipeTestID} {
		if rec := famDo(t, repo, famConfig(), &famOwner, "PUT", p, `{"shared":true,"expectedRevision":1}`); rec.Code != 400 || repo.calls != 0 {
			t.Fatal(p, rec.Code)
		}
	}
	if rec := famDo(t, repo, famConfig(), &famOwner, "POST", path, `{}`); rec.Code != 405 {
		t.Fatal(rec.Code)
	}
}

// ---- Migration and source-level proofs that need no database ----

func TestFamilyMigrationIsAdditiveAndLeavesRowsPrivate(t *testing.T) {
	raw, err := os.ReadFile("migrations/008_recipe_family_sharing.sql")
	if err != nil {
		t.Fatal(err)
	}
	var code []string
	for _, l := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(strings.TrimSpace(l), "--") {
			code = append(code, l)
		}
	}
	sqlText := strings.ToLower(strings.Join(code, "\n"))
	for _, banned := range []string{"drop ", "delete ", "truncate", "update ", "alter column", "rename", "grant ", "create role", "default", "not null", "set not", "create table", "create schema", "public."} {
		if strings.Contains(sqlText, banned) {
			t.Fatalf("migration contains non-additive or default-bearing %q", banned)
		}
	}
	adds := regexp.MustCompile(`alter table meal_planner\.recipes add column (\w+) (text|timestamptz)`).FindAllStringSubmatch(sqlText, -1)
	if len(adds) != 2 || adds[0][1] != "family_group_id" || adds[1][1] != "family_shared_at" {
		t.Fatalf("unexpected added columns %v", adds)
	}
	if !strings.Contains(sqlText, "insert into meal_planner.schema_migrations (version) values (8)") || !strings.HasPrefix(strings.TrimSpace(sqlText), "begin;") || !strings.HasSuffix(strings.TrimSpace(sqlText), "commit;") {
		t.Fatal("migration must be one transaction recording version 8")
	}
}

// Ordinary create and edit SQL must never write the sharing columns, so a recipe
// created, imported or edited through those paths cannot become shared.
func TestOrdinaryRecipeWritesNeverTouchSharingColumns(t *testing.T) {
	src, err := os.ReadFile("recipe_store.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	for _, marker := range []string{"INSERT INTO meal_planner.recipes (", "UPDATE meal_planner.recipes SET content="} {
		i := strings.Index(text, marker)
		if i < 0 {
			t.Fatal("statement not found", marker)
		}
		stmt := text[i : i+strings.Index(text[i:], "`")]
		if strings.Contains(stmt, "family") {
			t.Fatalf("ordinary statement writes sharing columns: %s", stmt)
		}
	}
	// Only SetFamilyShare writes them.
	if strings.Count(text, "family_group_id=$4") != 1 {
		t.Fatal("sharing columns written outside SetFamilyShare")
	}
}

// With the gate off the store must not reference the 008 column, so the app keeps
// working on a database where 008 has not been applied yet.
func TestStoreOmitsFamilyColumnWhenGateOff(t *testing.T) {
	off := &PostgresRecipeStore{}
	if strings.Contains(off.recipeColumns(), "family_group_id") {
		t.Fatal(off.recipeColumns())
	}
	if _, err := off.SetFamilyShare(context.Background(), famOwner, recipeTestID, 1, famGroup); err == nil {
		t.Fatal("must refuse when family sharing is off")
	}
	if !strings.Contains((&PostgresRecipeStore{family: true}).recipeColumns(), "family_group_id") {
		t.Fatal("enabled store must select the column")
	}
}
