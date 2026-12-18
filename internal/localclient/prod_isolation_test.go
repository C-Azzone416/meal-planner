package localclient

import (
	"context"
	"testing"
)

// Reverse isolation: the Preview sender accepts nothing Production-shaped.
const (
	prodShapedGrant = "mp_lc1_pd_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	prodShapedHost  = "https://prod-fake.example.test"
)

func TestPreviewRejectsProductionGrantOriginAndEnvironment(t *testing.T) {
	if _, err := newCredential([]byte(prodShapedGrant)); err == nil {
		t.Fatal("Preview accepted a Production-prefixed grant")
	}
	if (Profile{Environment: "production", APIOrigin: prodShapedHost, WebOrigin: prodShapedHost, BindingID: testBinding}).Validate() == nil {
		t.Fatal("Preview Profile accepted a Production profile")
	}
	key := CredentialKey{Environment: "production", APIOrigin: prodShapedHost, WebOrigin: prodShapedHost, BindingID: testBinding}
	if key.valid() {
		t.Fatal("Preview CredentialKey accepted Production")
	}
	store := NewMemoryCredentialStore()
	if _, err := store.Get(context.Background(), key); err == nil {
		t.Fatal("Preview store served a Production key")
	}
	scope := ledgerScope{Environment: "production", APIOrigin: prodShapedHost, BindingID: testBinding, LocalID: "drf_0123456789abcdefabcd", Revision: 1, ContentHash: "0123456789012345678901234567890123456789012345678901234567890123"}
	if validLedgerRecord(ledgerRecord{Version: ledgerVersion, Scope: scope, OperationKey: "snd_x"}) {
		t.Fatal("Preview ledger accepted a Production record")
	}
	if ledgerDirName == "outbound-ledger-prod-v1" || keychainService == "mealplanner.local-client.prod.v1" {
		t.Fatal("Preview namespace collides with Production")
	}
}
