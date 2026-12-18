package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// SDK 1.9 discards the response to a call the peer cancelled on a 2026-07-28 or later stateless session; earlier
// protocol versions keep answering it. These tests drive the real built binary (with the test-only stall build, so the
// handler is still running when the cancellation arrives) over that actual path, not just the gate's ID bookkeeping.
// Ordering is deterministic without sleeping: the call and its cancellation are written in ONE write, the SDK reads
// them in order, and the handler outlives the cancellation by the stall.

// sessionCallLine is draft_create as the session's protocol requires: stateless sessions carry the _meta triple on
// every request, exactly as proc.rpc adds it.
func sessionCallLine(p *proc, id int, title string) string {
	params := map[string]any{"name": "draft_create", "arguments": map[string]any{"draft": map[string]any{"title": title}}}
	if p.modern != "" {
		params["_meta"] = map[string]any{
			mcp.MetaKeyProtocolVersion:    p.modern,
			mcp.MetaKeyClientInfo:         map[string]any{"name": "subprocess-test", "version": "0"},
			mcp.MetaKeyClientCapabilities: map[string]any{},
		}
	}
	return p.frameLine(id, "tools/call", params)
}

func cancelLine(id int) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":%d,"reason":"test"}}`, id)
}

func hasAnyFrameForID(p *proc, id int) bool {
	for _, f := range p.snapshot() {
		if f["id"] == float64(id) {
			return true
		}
	}
	return false
}

const stallMS = 500

func modernVersions() []string {
	var out []string
	for _, v := range mcp.SupportedProtocolVersions() {
		if v >= "2026-07-28" {
			out = append(out, v)
		}
	}
	return out
}

func TestSupportsAtLeastOneStatelessVersion(t *testing.T) {
	if len(modernVersions()) == 0 {
		t.Fatal("no 2026-07-28 or later protocol version is supported; the stateless cancellation tests below would not run")
	}
}

// Control: without a cancellation the stalled call is answered and persisted, so the missing response in the next test
// is caused by the cancellation and not by a broken call path.
func TestSubprocessUncancelledStatelessCallIsAnswered(t *testing.T) {
	for _, version := range modernVersions() {
		t.Run(version, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "data")
			p := startBin(t, stallBinPath, dir, fmt.Sprintf("MEALPLANNER_TEST_STALL_MS=%d", stallMS), "MEALPLANNER_TEST_GRACE_MS=2500")
			p.initialize(version)
			p.sendRaw(sessionCallLine(p, 50, "Answered draft"))
			if code := p.shutdown(); code != 0 || strings.Contains(p.stderr.String(), "grace period") {
				t.Fatalf("code=%d stderr=%s", code, p.stderr.String())
			}
			p.assertStdoutClean()
			if !p.hasResponse(50) {
				t.Fatalf("uncancelled call was not answered: %v", p.snapshot())
			}
			if n := countDrafts(t, dir); n != 1 {
				t.Fatalf("uncancelled call persisted %d drafts, want 1", n)
			}
		})
	}
}

// tools/call admitted, notifications/cancelled processed: SDK 1.9 discards the response to the cancelled call on a
// stateless session. Closing stdin right after the cancellation would end the process before the stalled handler
// finishes (the gate stops waiting for a cancelled ID), which would make a missing response prove nothing. So the
// session stays open until a LATER, uncancelled call with the same stall has been answered (it started after the
// cancelled handler, so the cancelled handler's response, had it not been dropped, was written by then or with it)
// and one more round trip has completed. Only then does stdin close, and the process must exit 0 within the grace.
func TestSubprocessPeerCancelledStatelessResponseIsDropped(t *testing.T) {
	for _, version := range modernVersions() {
		t.Run(version, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "data")
			p := startBin(t, stallBinPath, dir, fmt.Sprintf("MEALPLANNER_TEST_STALL_MS=%d", stallMS), "MEALPLANNER_TEST_GRACE_MS=2500")
			p.initialize(version)
			started := time.Now()
			p.sendRaw(sessionCallLine(p, 50, "Cancelled draft") + "\n" + cancelLine(50) + "\n" + sessionCallLine(p, 51, "Answered draft"))
			p.await(func(f map[string]any) bool { return f["id"] == float64(51) && f["method"] == nil })
			if elapsed := time.Since(started); elapsed < stallMS*time.Millisecond {
				t.Fatalf("the later stalled call was answered after %v, before its stall elapsed", elapsed)
			}
			if r := p.rpc("tools/list", map[string]any{}); r["error"] != nil {
				t.Fatalf("tools/list: %v", r["error"])
			}
			closing := time.Now()
			code := p.shutdown()
			if code != 0 || strings.Contains(p.stderr.String(), "grace period") {
				t.Fatalf("code=%d stderr=%s", code, p.stderr.String())
			}
			if elapsed := time.Since(closing); elapsed >= 2500*time.Millisecond {
				t.Fatalf("shutdown took %v, not within the grace period", elapsed)
			}
			p.assertStdoutClean()
			if hasAnyFrameForID(p, 50) {
				t.Fatalf("the SDK must not answer a call the peer cancelled on %s: %v", version, p.snapshot())
			}
			if n := countDrafts(t, dir); n != 1 {
				t.Fatalf("persisted %d drafts, want exactly the uncancelled one", n)
			}
		})
	}
}

// Contrast: on a session that negotiated an earlier protocol the same sequence is still answered, so the drop above is
// specific to stateless sessions and not an artifact of the sequence or the stall.
func TestSubprocessPeerCancelledLegacyResponseIsStillSent(t *testing.T) {
	legacy := mcp.SupportedProtocolVersions()[1]
	if legacy >= "2026-07-28" {
		t.Fatalf("expected a pre-2026 version at index 1, got %s", legacy)
	}
	dir := filepath.Join(t.TempDir(), "data")
	p := startBin(t, stallBinPath, dir, fmt.Sprintf("MEALPLANNER_TEST_STALL_MS=%d", stallMS), "MEALPLANNER_TEST_GRACE_MS=2500")
	p.initialize(legacy)
	p.sendRaw(sessionCallLine(p, 50, "Cancelled draft") + "\n" + cancelLine(50) + "\n" + sessionCallLine(p, 51, "Answered draft"))
	p.await(func(f map[string]any) bool { return f["id"] == float64(51) && f["method"] == nil })
	if r := p.rpc("tools/list", map[string]any{}); r["error"] != nil {
		t.Fatalf("tools/list: %v", r["error"])
	}
	if code := p.shutdown(); code != 0 {
		t.Fatalf("code=%d stderr=%s", code, p.stderr.String())
	}
	if !p.hasResponse(50) {
		t.Fatalf("%s did not answer the cancelled call: %v", legacy, p.snapshot())
	}
}

// A cancelled ID stays reserved: reusing it on a stateless session is a protocol error that ends the session, so a
// dropped response can never be confused with a later call that reuses the ID.
func TestSubprocessCancelledIDStaysReservedOnStatelessSessions(t *testing.T) {
	for _, version := range modernVersions() {
		t.Run(version, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "data")
			p := startBin(t, stallBinPath, dir, fmt.Sprintf("MEALPLANNER_TEST_STALL_MS=%d", stallMS), "MEALPLANNER_TEST_GRACE_MS=2500")
			p.initialize(version)
			p.sendRaw(sessionCallLine(p, 50, "First, cancelled") + "\n" + cancelLine(50) + "\n" + sessionCallLine(p, 50, "Reused ID"))
			code := p.shutdown()
			if code != 1 || !strings.Contains(p.stderr.String(), "request id already used") {
				t.Fatalf("code=%d stderr=%s", code, p.stderr.String())
			}
			if hasAnyFrameForID(p, 50) {
				t.Fatalf("a cancelled or reused ID was answered: %v", p.snapshot())
			}
			if n := countDrafts(t, dir); n != 0 {
				t.Fatalf("persisted %d drafts, want none (cancelled, and the reuse never ran)", n)
			}
		})
	}
}
