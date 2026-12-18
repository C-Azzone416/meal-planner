package hosted

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

// Family sharing is a pilot, default-off feature. Everything that decides who may
// publish and into which Family group comes from server configuration, never from
// request input. A recipe is PRIVATE unless its owner explicitly shares it here;
// ordinary create, edit and import code paths never touch the sharing columns.

const (
	EnvFamilySharingEnabled    = "MEAL_FAMILY_SHARING_ENABLED"
	EnvFamilySharingPublishers = "MEAL_FAMILY_SHARING_PUBLISHERS"
	EnvFamilySharingGroup      = "MEAL_FAMILY_SHARING_GROUP_ID"
)

var familyGroupPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`)

// FamilySharingConfig is the validated server configuration. Its zero value is OFF.
type FamilySharingConfig struct {
	Enabled bool
	// Publishers are verified immutable (issuer, subject) pairs, never emails.
	Publishers map[RecipeOwner]bool
	GroupID    string
}

// ErrFamilySharingMisconfigured means the gate is on but the allowlist or group is
// missing or invalid. Callers must fail closed.
var ErrFamilySharingMisconfigured = errors.New("family sharing is not configured")

// LoadFamilySharingConfig reads the gate, publisher allowlist and group from env.
// Only the exact value "true" enables the gate. PUBLISHERS is a JSON array of
// {"issuer":..., "subject":...} objects.
func LoadFamilySharingConfig(getenv func(string) string) FamilySharingConfig {
	if getenv(EnvFamilySharingEnabled) != "true" {
		return FamilySharingConfig{}
	}
	cfg := FamilySharingConfig{Enabled: true, Publishers: map[RecipeOwner]bool{}}
	var list []struct {
		Issuer  string `json:"issuer"`
		Subject string `json:"subject"`
	}
	dec := json.NewDecoder(strings.NewReader(getenv(EnvFamilySharingPublishers)))
	dec.DisallowUnknownFields()
	if dec.Decode(&list) == nil && dec.More() == false {
		for _, p := range list {
			if o := (RecipeOwner{p.Issuer, p.Subject}); validRecipeOwner(o) {
				cfg.Publishers[o] = true
			}
		}
	}
	if g := getenv(EnvFamilySharingGroup); familyGroupPattern.MatchString(g) {
		cfg.GroupID = g
	}
	return cfg
}

// OSFamilySharingConfig loads the configuration from the process environment.
func OSFamilySharingConfig() FamilySharingConfig { return LoadFamilySharingConfig(os.Getenv) }

// ready reports whether sharing is fully and validly configured.
func (c FamilySharingConfig) ready() bool {
	return c.Enabled && len(c.Publishers) > 0 && familyGroupPattern.MatchString(c.GroupID)
}

// FamilyShareRepository changes only the sharing binding. groupID "" stops sharing.
// It fails closed with ErrRecipeNotFound for a non-owner and ErrRecipeConflict when
// expectedRevision is stale.
type FamilyShareRepository interface {
	SetFamilyShare(ctx context.Context, owner RecipeOwner, id string, expectedRevision int64, groupID string) (RecipeEnvelope, error)
}

// FamilySharingHandler must be wrapped in RequireUser.
//
//	GET  ?          -> 200 {"eligible":bool}; 404 when the gate is off; 503 if misconfigured
//	PUT  ?id=<uuid> -> body {"shared":bool,"expectedRevision":n}; returns the recipe envelope
//
// Sharing requires the gate, a valid configuration and an allowlisted owner. Stopping
// requires the gate and the owner only, so a removed publisher can still withdraw.
func FamilySharingHandler(repo FamilyShareRepository, cfg FamilySharingConfig) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		identity, ok := UserFromContext(r.Context())
		if !ok || identity.Issuer == "" || identity.Subject == "" {
			recipeError(w, 401, "unauthorized", "Sign in to access recipes.")
			return
		}
		if !cfg.Enabled {
			recipeError(w, 404, "not_found", "Not found.")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodPut {
			w.Header().Set("Allow", "GET, PUT")
			recipeError(w, 405, "method_not_allowed", "Method not allowed.")
			return
		}
		owner := RecipeOwner{Issuer: identity.Issuer, Subject: identity.Subject}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			recipeError(w, 400, "invalid_request", "Invalid query.")
			return
		}
		if r.Method == http.MethodGet {
			if len(query) != 0 {
				recipeError(w, 400, "invalid_request", "Invalid query.")
				return
			}
			if !cfg.ready() {
				recipeError(w, 503, "unavailable", "Family sharing is unavailable.")
				return
			}
			recipeJSON(w, 200, map[string]bool{"eligible": cfg.Publishers[owner]})
			return
		}
		ids := query["id"]
		if len(query) != 1 || len(ids) != 1 || !recipeUUID.MatchString(ids[0]) {
			recipeError(w, 400, "invalid_request", "Invalid recipe ID.")
			return
		}
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || media != "application/json" {
			recipeError(w, 415, "invalid_request", "Use application/json.")
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
		if err != nil {
			recipeError(w, 413, "invalid_request", "Request too large.")
			return
		}
		fields, err := recipeObjectFields(raw, map[string]bool{"shared": true, "expectedRevision": true})
		if err != nil || len(fields) != 2 {
			recipeError(w, 400, "invalid_request", "Invalid sharing request.")
			return
		}
		var shared bool
		var revision int64
		if bytes.Equal(bytes.TrimSpace(fields["shared"]), []byte("true")) {
			shared = true
		} else if !bytes.Equal(bytes.TrimSpace(fields["shared"]), []byte("false")) {
			recipeError(w, 400, "invalid_request", "Invalid sharing request.")
			return
		}
		if json.Unmarshal(fields["expectedRevision"], &revision) != nil || revision < 1 || revision > 9007199254740991 {
			recipeError(w, 400, "invalid_request", "A valid expectedRevision is required.")
			return
		}
		group := ""
		if shared {
			if !cfg.ready() {
				recipeError(w, 503, "unavailable", "Family sharing is unavailable.")
				return
			}
			if !cfg.Publishers[owner] {
				recipeError(w, 403, "forbidden", "This account cannot share recipes with the Family.")
				return
			}
			group = cfg.GroupID
		}
		if repo == nil {
			recipeError(w, 503, "unavailable", "Recipe storage is unavailable.")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		recipe, err := repo.SetFamilyShare(ctx, owner, ids[0], revision, group)
		if err != nil {
			recipeRepositoryError(w, err)
			return
		}
		recipeJSON(w, 200, recipe)
	})
}
