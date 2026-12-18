package prodsender

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Config is the non-secret enablement file. There is deliberately no origin or
// URL field, no grant, and no environment variable that can enable or redirect.
type Config struct {
	Version           int    `json:"version"`
	Enabled           bool   `json:"enabled"`
	BindingID         string `json:"binding_id"`
	OriginFingerprint string `json:"origin_fingerprint,omitempty"` // diagnostic tripwire only
}

const configFileName = "production-sender.json"

// ConfigPath places the file under the caller-supplied user config dir.
func ConfigPath(userConfigDir string) string {
	return filepath.Join(userConfigDir, "mealplanner", configFileName)
}

// loadConfig is strict: regular file (no symlink), owner-only 0600, size-capped,
// unknown fields and duplicate keys rejected, version 1. Any problem => error
// (callers treat as disabled).
func loadConfig(path string, p pin) (Config, error) {
	var cfg Config
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() < 2 || info.Size() > 4096 {
		return cfg, ErrUnavailable
	}
	if st, ok := fileOwnerOK(info); !ok || !st {
		return cfg, ErrUnavailable
	}
	f, err := os.Open(path)
	if err != nil {
		return cfg, ErrUnavailable
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, 4097))
	if err != nil || len(raw) > 4096 || hasDuplicateKeys(raw) {
		return cfg, ErrUnavailable
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || dec.Decode(new(any)) != io.EOF || cfg.Version != 1 {
		return Config{}, ErrUnavailable
	}
	if cfg.BindingID != "" && !safeBindingID(cfg.BindingID) {
		return Config{}, ErrUnavailable
	}
	if cfg.OriginFingerprint != "" && cfg.OriginFingerprint != p.fingerprint() {
		return Config{}, ErrUnavailable
	}
	return cfg, nil
}

// hasDuplicateKeys reports duplicate keys at the top level of a JSON object, or
// any non-object / malformed input (treated as hostile).
func hasDuplicateKeys(raw []byte) bool {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if d, ok := tok.(json.Delim); err != nil || !ok || d != '{' {
		return true
	}
	seen := map[string]bool{}
	for dec.More() {
		k, err := dec.Token()
		key, ok := k.(string)
		key = strings.ToLower(key) // encoding/json matches keys case-insensitively
		if err != nil || !ok || seen[key] {
			return true
		}
		seen[key] = true
		var skip json.RawMessage
		if dec.Decode(&skip) != nil {
			return true
		}
	}
	return false
}

// gates are the independent enablement conditions. Production code only ever
// uses realGates(); tests construct others to prove each gate alone blocks.
type gates struct {
	tag    bool
	source bool
}

func realGates() gates { return gates{tag: compiledWithTag, source: productionSourceEnabled} }

// Options for Enable. Store and DataDir are caller-injected; nothing is read
// from the environment.
type Options struct {
	ConfigDir  string // user config dir (caller supplies; e.g. os.UserConfigDir())
	DataDir    string // absolute draft data dir for the ledger
	Credential CredentialStore
}

// Enable returns a Sender only when ALL gates pass: build tag, source const,
// verified pinned origin, valid config with enabled:true, and a registered
// credential in the Production namespace. Otherwise it returns (nil, err) and
// the MCP tool must not be registered. It performs no network I/O.
func Enable(ctx context.Context, o Options) (Sender, error) {
	return enable(ctx, realGates(), compiledPin, o, nil)
}

func enable(ctx context.Context, g gates, p pin, o Options, doer httpDoer) (Sender, error) {
	if !g.tag || !g.source || !p.usable() || o.Credential == nil || !filepath.IsAbs(o.ConfigDir) {
		return nil, ErrUnavailable
	}
	cfg, err := loadConfig(ConfigPath(o.ConfigDir), p)
	if err != nil || !cfg.Enabled || cfg.BindingID == "" {
		return nil, ErrUnavailable
	}
	profile, err := newProfile(p, cfg.BindingID)
	if err != nil {
		return nil, err
	}
	cred, err := o.Credential.Get(ctx, credentialKey(profile))
	if err != nil || !cred.valid() {
		cred.clear()
		return nil, ErrCredentialMissing
	}
	cred.clear()
	ledger, err := openLedger(p, o.DataDir)
	if err != nil {
		return nil, err
	}
	if doer == nil {
		doer = noRedirectClient()
	}
	c, err := newWithDoer(profile, o.Credential, ledger, doer)
	if err != nil || c == nil {
		return nil, ErrUnavailable
	}
	return c, nil
}
