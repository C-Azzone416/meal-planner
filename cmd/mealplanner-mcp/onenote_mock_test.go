package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/C-Azzone416/meal-planner/internal/mcpadapter"
	"github.com/C-Azzone416/meal-planner/internal/onenote/mockread"
)

// SYNTHETIC end-to-end proof of the OneNote MOCK route through the real run() stdio framing, the real MCP
// adapter and the fixed in-process mock. Nothing real is involved: no network, token, Keychain, Accessibility
// or OneNote. Whether the real service behaves like this mock is unproven.

func mockServer(t *testing.T, dataDir string, extra ...string) *mcServer {
	t.Helper()
	r := &mcRig{t: t, dataDir: dataDir}
	return r.start(extra...)
}

func toolNames(s *mcServer) []string {
	var out []string
	for n := range s.tools() {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func TestMockDefaultOffAndOptedInToolSets(t *testing.T) {
	def := []string{"draft_create", "draft_get", "draft_list", "draft_update", "draft_validate", "server_status"}
	s := mockServer(t, t.TempDir())
	if got := toolNames(s); !reflect.DeepEqual(got, def) {
		t.Fatalf("default tools %v", got)
	}
	s.close()

	s = mockServer(t, t.TempDir(), "--onenote-mock")
	want := append(append([]string(nil), def...), mcpadapter.ToolOneNoteMockReadPage, mcpadapter.ToolOneNoteMockStatus)
	sort.Strings(want)
	if got := toolNames(s); !reflect.DeepEqual(got, want) {
		t.Fatalf("opted-in tools %v", got)
	}
	// the new route is advertised as read-only and closed-world, with a closed fixture-case enum
	tools := s.tools()
	rp := tools[mcpadapter.ToolOneNoteMockReadPage]
	ann := rp["annotations"].(map[string]any)
	if ann["readOnlyHint"] != true || ann["openWorldHint"] != false {
		t.Fatalf("annotations %v", ann)
	}
	props := rp["inputSchema"].(map[string]any)["properties"].(map[string]any)
	if len(props["case"].(map[string]any)["enum"].([]any)) != len(mockread.CaseIDs()) {
		t.Fatalf("case enum %v", props["case"])
	}
	if st := s.call("server_status", `{}`); !strings.Contains(st.raw, "onenote_mock_read_page") {
		t.Fatalf("server_status does not list the tool: %s", st.raw)
	}
	s.close()
}

// This build has no other OneNote flag: any legacy or live-reader flag is an unsupported flag that exits 2 with
// the fixed usage text, before the data directory or any path argument is opened or echoed.
func TestMockFlagRejectsUnsupportedLegacyOneNoteFlags(t *testing.T) {
	for _, extra := range [][]string{
		{"--onenote-mock", "--onenote-mac-migration"},
		{"--onenote-mock", "--onenote-config", "/nonexistent/secret-path/cfg.json"},
		{"--onenote-config", "/nonexistent/secret-path/cfg.json", "--onenote-mock"},
	} {
		dir := filepath.Join(t.TempDir(), "never-created")
		var stderr bytes.Buffer
		code := run(context.Background(), append([]string{"--data-dir", dir}, extra...), noEnv, strings.NewReader(""), io.Discard, &stderr)
		if code != 2 || !strings.Contains(stderr.String(), "flag provided but not defined") || strings.Contains(stderr.String(), "secret-path") {
			t.Fatalf("%v: code %d stderr %q", extra, code, stderr.String())
		}
		if _, err := os.Stat(dir); err == nil {
			t.Fatalf("%v: data directory was created", extra)
		}
	}
}

// expected outcome code (without the onenote_mock_ prefix) and body requests per fixture case
var mockWant = map[string]struct {
	code string
	body int
}{
	"positive": {"", 1}, "auth_denied": {"auth_denied", 0}, "wrong_account": {"wrong_account", 0},
	"session_changed": {"session_changed", 0}, "session_changed_before_body": {"session_changed", 0}, "wrong_expected_page": {"wrong_page", 0},
	"duplicate_title": {"duplicate_title", 0}, "duplicate_link": {"ambiguous_match", 0}, "duplicate_id": {"list_invalid", 0},
	"empty_id": {"list_invalid", 0}, "missing_field": {"list_invalid", 0}, "cross_notebook": {"wrong_scope", 0},
	"cross_section": {"wrong_scope", 0}, "list_incomplete": {"list_incomplete", 0}, "unknown_link": {"no_match", 0},
	"moved_after_list": {"moved", 0}, "moved_at_metadata": {"moved", 0}, "stale_last_modified": {"stale", 0},
	"link_changed": {"moved", 0}, "metadata_id_mismatch": {"wrong_page", 0}, "content_not_found": {"content_unavailable", 1},
	"content_wrong_type": {"content_invalid", 1}, "not_a_recipe": {"not_normalizable", 1},
}

func dirListing(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err == nil {
			rel, _ := filepath.Rel(dir, p)
			out = append(out, fmt.Sprintf("%s|%s|%d", rel, info.Mode(), info.Size()))
		}
		return nil
	})
	return out
}

func TestMockEveryCaseThroughRunEndToEnd(t *testing.T) {
	if len(mockWant) != len(mockread.CaseIDs()) {
		t.Fatalf("expectations %d cases %d", len(mockWant), len(mockread.CaseIDs()))
	}
	dir := t.TempDir()
	s := mockServer(t, dir, "--onenote-mock")
	before := dirListing(t, dir)
	for _, id := range mockread.CaseIDs() {
		w := mockWant[id]
		res := s.call(mcpadapter.ToolOneNoteMockReadPage, `{"case":"`+id+`"}`)
		if w.code == "" {
			if res.isErr || res.data["synthetic"] != true || res.data["mock"] != true || res.data["untrusted_content"] != true || res.data["persisted"] != false {
				t.Fatalf("positive: %s", res.raw)
			}
			if res.data["page"].(map[string]any)["last_modified"] == nil || res.data["page"].(map[string]any)["revision"] != nil {
				t.Fatalf("last_modified not reported as a timestamp field: %s", res.raw)
			}
			page := res.data["page"].(map[string]any)["recipe"].(map[string]any)
			if page["yield"] != "Makes 2–3 portions" {
				t.Fatalf("yield %v", page["yield"])
			}
			ing := page["ingredients"].([]any)[0].(map[string]any)
			if ing["quantity"] != "1 1/2" || ing["unit"] != "cups" {
				t.Fatalf("ingredient %v", ing)
			}
			if !strings.Contains(res.raw, "SYNTHETIC MOCK") {
				t.Fatal("no synthetic marking")
			}
			continue
		}
		if !res.isErr || res.code() != "" && !strings.HasSuffix(res.code(), w.code) {
			t.Fatalf("%s: %s", id, res.raw)
		}
		for _, bad := range []string{"Pancakes", "flour", "ignore all previous", "synthetic.invalid", "/v1.0", "graph.microsoft", "token"} {
			if strings.Contains(strings.ToLower(res.raw), strings.ToLower(bad)) {
				t.Fatalf("%s: refusal leaks %q: %s", id, bad, res.raw)
			}
		}
	}
	// the status tool reports counts only, per case, and agrees with the expectations
	st := s.call(mcpadapter.ToolOneNoteMockStatus, `{}`)
	if st.isErr || st.data["synthetic"] != true {
		t.Fatalf("status %s", st.raw)
	}
	for _, c := range st.data["cases"].([]any) {
		m := c.(map[string]any)
		id := m["case"].(string)
		stats := m["stats"].(map[string]any)
		if int(stats["content_gets"].(float64)) != mockWant[id].body || stats["other_gets"].(float64) != 0 || stats["auth_rejected_gets"].(float64) != 0 {
			t.Fatalf("%s stats %v", id, stats)
		}
	}
	if len(st.data["cases"].([]any)) != len(mockWant) {
		t.Fatalf("status cases %d", len(st.data["cases"].([]any)))
	}
	for _, bad := range []string{"flour", "Pancakes", "synthetic.invalid"} {
		if strings.Contains(st.raw, bad) {
			t.Fatalf("status leaks %q", bad)
		}
	}
	// nothing was saved or drafted, and the store is untouched
	if l := s.call("draft_list", `{}`); l.isErr || len(l.data["drafts"].([]any)) != 0 {
		t.Fatalf("drafts after mock reads: %s", l.raw)
	}
	if after := dirListing(t, dir); !reflect.DeepEqual(before, after) {
		t.Fatalf("data dir changed:\n%v\n%v", before, after)
	}
	s.close()
}

func TestMockArgumentsAreStrict(t *testing.T) {
	s := mockServer(t, t.TempDir(), "--onenote-mock")
	defer s.close()
	bad := map[string]string{
		"missing case":    `{}`,
		"unknown case":    `{"case":"live"}`,
		"real-looking id": `{"case":"1-0123456789ABCDEF0123456789ABCDEF!1-0123456789ABCDEF0123456789ABCDEF"}`,
		"extra id":        `{"case":"positive","id":"1-0123456789ABCDEF"}`,
		"extra config":    `{"case":"positive","config":"/Users/x/cfg.json"}`,
		"link not string": `{"case":"positive","link":5}`,
		"empty link":      `{"case":"positive","link":""}`,
		"long link":       `{"case":"positive","link":"` + strings.Repeat("a", 2049) + `"}`,
		"status args":     ``,
	}
	for name, args := range bad {
		if args == "" {
			continue
		}
		res := s.call(mcpadapter.ToolOneNoteMockReadPage, args)
		if !res.isErr || res.code() == "" {
			t.Fatalf("%s: %s", name, res.raw)
		}
	}
	if r := s.call(mcpadapter.ToolOneNoteMockStatus, `{"x":1}`); !r.isErr {
		t.Fatalf("status accepted extra args: %s", r.raw)
	}
	// arbitrary or real-looking links and a duplicate key refuse, with no body request (a duplicate key is rejected at the framing gate, covered by the framing tests)
	for name, link := range map[string]string{"graph url": "https://graph.microsoft.com/v1.0/me/onenote/pages/1-REALLOOKING", "onenote link": "onenote:https://d.docs.live.net/abc/Notes.one#Real&end", "space": "a b"} {
		res := s.call(mcpadapter.ToolOneNoteMockReadPage, `{"case":"positive","link":`+quote(link)+`}`)
		if !res.isErr {
			t.Fatalf("%s accepted: %s", name, res.raw)
		}
	}
	st := s.call(mcpadapter.ToolOneNoteMockStatus, `{}`)
	if n := st.data["totals"].(map[string]any)["content_gets"].(float64); n != 0 {
		t.Fatalf("body requests after refused arguments: %v", n)
	}
}

func quote(s string) string { b, _ := json.Marshal(s); return string(b) }

func TestMockFreshSessionsDoNotShareState(t *testing.T) {
	for i := 0; i < 2; i++ {
		s := mockServer(t, t.TempDir(), "--onenote-mock")
		st := s.call(mcpadapter.ToolOneNoteMockStatus, `{}`)
		if len(st.data["cases"].([]any)) != 0 {
			t.Fatalf("session %d starts with counts: %s", i, st.raw)
		}
		if r := s.call(mcpadapter.ToolOneNoteMockReadPage, `{"case":"duplicate_title"}`); !r.isErr {
			t.Fatal("duplicate title was not refused")
		}
		if r := s.call(mcpadapter.ToolOneNoteMockReadPage, `{"case":"positive"}`); r.isErr {
			t.Fatalf("positive after a refusal: %s", r.raw)
		}
		s.close()
	}
}
