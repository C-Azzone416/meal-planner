package mcpadapter_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/C-Azzone416/meal-planner/internal/mcpadapter"
	"github.com/C-Azzone416/meal-planner/internal/onenote/mockread"
)

// fakeMock is a test seam for the adapter's wiring and error mapping only; it records calls.
type fakeMock struct {
	reads, statuses  int
	gotCase, gotLink string
	err              error
}

func (f *fakeMock) Read(_ context.Context, c, l string) (mockread.Result, error) {
	f.reads++
	f.gotCase, f.gotLink = c, l
	return mockread.Result{Synthetic: true, Mock: true, Case: c}, f.err
}
func (f *fakeMock) Status(context.Context) mockread.Status {
	f.statuses++
	return mockread.Status{Synthetic: true, Mock: true, Cases: []mockread.CaseStatus{}}
}

func TestMockToolsAreOptInLazyAndMapErrorsToFixedCodes(t *testing.T) {
	// default: not advertised
	if got := mockToolNames(t, setup(t)); len(got) != 6 {
		t.Fatalf("default tools %v", got)
	}
	f := &fakeMock{}
	e := setup(t, mcpadapter.WithOneNoteMock(f))
	got := mockToolNames(t, e)
	if len(got) != 8 {
		t.Fatalf("opted-in tools %v", got)
	}
	if f.reads != 0 || f.statuses != 0 {
		t.Fatalf("called during discovery: %+v", f)
	}
	ops := e.ok(mcpadapter.ToolServerStatus, map[string]any{})["operations"].([]any)
	if len(ops) != 8 || ops[6] != mcpadapter.ToolOneNoteMockStatus || ops[7] != mcpadapter.ToolOneNoteMockReadPage {
		t.Fatalf("operations %v", ops)
	}
	e.ok(mcpadapter.ToolOneNoteMockReadPage, map[string]any{"case": "positive", "link": "x"})
	if f.reads != 1 || f.gotCase != "positive" || f.gotLink != "x" {
		t.Fatalf("not forwarded: %+v", f)
	}
	for name, args := range map[string]map[string]any{"unknown case": {"case": "live"}, "extra": {"case": "positive", "id": "1"}, "missing": {}} {
		if res, _ := e.call(mcpadapter.ToolOneNoteMockReadPage, args); res == nil || !res.IsError {
			t.Fatalf("%s accepted", name)
		}
	}
	if f.reads != 1 {
		t.Fatalf("schema-invalid calls reached the mock: %d", f.reads)
	}
	// a failure is mapped to a fixed redacted code; provider text never appears
	for err, want := range map[error]string{
		&mockread.Failure{Code: "wrong_page"}:           "onenote_mock_wrong_page",
		&mockread.Failure{Code: "invalid_case"}:         "onenote_mock_invalid_case",
		errors.New("RAW PROVIDER TEXT /Users/x/secret"): "onenote_mock_unavailable",
	} {
		f.err = err
		em := e.fail(mcpadapter.ToolOneNoteMockReadPage, map[string]any{"case": "positive"})
		b := text2(em)
		if em["code"] != want || strings.Contains(b, "RAW PROVIDER") || strings.Contains(b, "/Users/") {
			t.Fatalf("%v -> %s", err, b)
		}
	}
}

func text2(m map[string]any) string {
	var sb strings.Builder
	for k, v := range m {
		sb.WriteString(k)
		sb.WriteString("=")
		if s, ok := v.(string); ok {
			sb.WriteString(s)
		}
		sb.WriteString(";")
	}
	return sb.String()
}

func mockToolNames(t *testing.T, e *env) []string {
	t.Helper()
	res, err := e.cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range res.Tools {
		names = append(names, tool.Name)
	}
	return names
}
