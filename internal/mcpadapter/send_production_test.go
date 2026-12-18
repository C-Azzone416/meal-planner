package mcpadapter_test

import (
	"context"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/C-Azzone416/meal-planner/internal/core/draft"
	"github.com/C-Azzone416/meal-planner/internal/mcpadapter"
	"github.com/C-Azzone416/meal-planner/internal/prodsender"
)

type fakeProdSender struct {
	called   int
	got      draft.Draft
	expected int64
	err      error
}

func (s *fakeProdSender) Send(_ context.Context, d draft.Draft, rev int64) (prodsender.SendResult, error) {
	s.called++
	s.got, s.expected = d, rev
	if s.err != nil {
		return prodsender.SendResult{}, s.err
	}
	return prodsender.SendResult{State: prodsender.SendPending, Environment: "production", Revision: rev, ContentHashPrefix: "abcdef012345", Message: "Waiting for owner approval in PRODUCTION."}, nil
}

func toolNames(t *testing.T, e *env) map[string]bool {
	t.Helper()
	tools, err := e.cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]bool{}
	for _, tool := range tools.Tools {
		m[tool.Name] = true
	}
	return m
}

func TestProductionToolAbsentByDefaultAndOnlyWhenInjected(t *testing.T) {
	e := setup(t)
	names := toolNames(t, e)
	if names[mcpadapter.ToolDraftSendProduction] || names[mcpadapter.ToolDraftSend] || len(names) != 6 {
		t.Fatalf("default tools = %v", names)
	}
	// Preview-only: no production tool.
	e = setup(t, mcpadapter.WithDraftSender(&fakeSender{}))
	if names = toolNames(t, e); names[mcpadapter.ToolDraftSendProduction] || !names[mcpadapter.ToolDraftSend] {
		t.Fatalf("preview-only tools = %v", names)
	}
	// Production-only: production tool, and NOT the Preview tool.
	e = setup(t, mcpadapter.WithProductionSender(&fakeProdSender{}))
	if names = toolNames(t, e); !names[mcpadapter.ToolDraftSendProduction] || names[mcpadapter.ToolDraftSend] || len(names) != 7 {
		t.Fatalf("prod-only tools = %v", names)
	}
}

func TestPreviewAndProductionAreNeverRegisteredTogether(t *testing.T) {
	prev, prod := &fakeSender{}, &fakeProdSender{}
	for _, opts := range [][]mcpadapter.Option{
		{mcpadapter.WithDraftSender(prev), mcpadapter.WithProductionSender(prod)},
		{mcpadapter.WithProductionSender(prod), mcpadapter.WithDraftSender(prev)},
	} {
		e := setup(t, opts...)
		names := toolNames(t, e)
		if names[mcpadapter.ToolDraftSend] || names[mcpadapter.ToolDraftSendProduction] || len(names) != 6 {
			t.Fatalf("both injected => tools %v", names)
		}
		res, err := e.call(mcpadapter.ToolDraftSendProduction, map[string]any{"id": "drf_0123456789abcdefabcd", "expected_revision": 1})
		if err == nil && !res.IsError {
			t.Fatal("unregistered production tool was callable")
		}
	}
	if prev.called != 0 || prod.called != 0 {
		t.Fatal("a sender was invoked")
	}
}

func TestProductionSendIsRevisionBoundAndTargetsOnlyProductionSender(t *testing.T) {
	prod := &fakeProdSender{}
	prev := &fakeSender{}
	e := setup(t, mcpadapter.WithProductionSender(prod))
	id := e.create("Production synthetic draft")
	res := mustCallWith(t, e, mcpadapter.ToolDraftSendProduction, map[string]any{"id": id, "expected_revision": 1})
	enc := text(res)
	if prod.called != 1 || prod.got.ID != id || prod.expected != 1 || prev.called != 0 {
		t.Fatalf("calls: prod=%d prev=%d", prod.called, prev.called)
	}
	if !strings.Contains(enc, "production") || strings.Contains(enc, "mp_lc1") || strings.Contains(enc, "snd_") {
		t.Fatalf("result: %s", enc)
	}
	stale := e.fail(mcpadapter.ToolDraftSendProduction, map[string]any{"id": id, "expected_revision": 2})
	if stale["code"] != draft.CodeRevisionMismatch || prod.called != 1 {
		t.Fatalf("stale = %v calls=%d", stale, prod.called)
	}
	// error mapping
	prod.err = prodsender.ErrCredentialMissing
	if f := e.fail(mcpadapter.ToolDraftSendProduction, map[string]any{"id": id, "expected_revision": 1}); f["code"] != "send_not_connected" ||
		!strings.Contains(f["message"].(string), "Production") {
		t.Fatalf("mapped = %v", f)
	}
	prod.err = prodsender.ErrRevisionChanged
	if f := e.fail(mcpadapter.ToolDraftSendProduction, map[string]any{"id": id, "expected_revision": 1}); f["code"] != draft.CodeRevisionMismatch {
		t.Fatalf("mapped = %v", f)
	}
	status := e.ok(mcpadapter.ToolServerStatus, map[string]any{})
	ops := status["operations"].([]any)
	if len(ops) != 7 || ops[6] != mcpadapter.ToolDraftSendProduction {
		t.Fatalf("operations = %v", ops)
	}
	_ = mcp.Tool{}
}
