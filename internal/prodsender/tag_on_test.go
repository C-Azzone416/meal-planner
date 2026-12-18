//go:build prodsender

package prodsender

import (
	"context"
	"testing"
)

// Even built WITH the tag, the source const and placeholder keep it off.
func TestTaggedBuildStillOffByDefault(t *testing.T) {
	if !compiledWithTag || !realGates().tag {
		t.Fatal("tag not applied")
	}
	if realGates().source {
		t.Fatal("source const must stay false")
	}
	if s, err := Enable(context.Background(), Options{ConfigDir: t.TempDir(), DataDir: t.TempDir(), Credential: NewMemoryCredentialStore()}); err == nil || s != nil {
		t.Fatal("enabled under tag alone")
	}
}
