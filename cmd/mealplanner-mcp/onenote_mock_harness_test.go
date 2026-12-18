package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// Minimal in-process stdio harness for the SYNTHETIC OneNote mock end-to-end tests: it drives the real run()
// with pipes and reads JSON-RPC frames. No process, network or file outside the test's own data directory.

const initFrames = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}` + "\n" +
	`{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n" +
	`{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n"

type mcRig struct {
	t       *testing.T
	dataDir string
}

type mcOut struct {
	mu   sync.Mutex
	all  bytes.Buffer
	part []byte
	resp map[int]chan map[string]any
}

func (o *mcOut) ch(id int) chan map[string]any {
	if o.resp[id] == nil {
		o.resp[id] = make(chan map[string]any, 1)
	}
	return o.resp[id]
}

func (o *mcOut) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.all.Write(p)
	o.part = append(o.part, p...)
	for {
		i := bytes.IndexByte(o.part, '\n')
		if i < 0 {
			break
		}
		var m map[string]any
		if json.Unmarshal(o.part[:i], &m) == nil {
			if id, ok := m["id"].(float64); ok {
				o.ch(int(id)) <- m
			}
		}
		o.part = o.part[i+1:]
	}
	return len(p), nil
}

func (o *mcOut) text() string { o.mu.Lock(); defer o.mu.Unlock(); return o.all.String() }

type mcServer struct {
	t      *testing.T
	in     *io.PipeWriter
	out    *mcOut
	stderr *bytes.Buffer
	done   chan int
	nextID int
}

func (r *mcRig) start(extra ...string) *mcServer {
	r.t.Helper()
	pr, pw := io.Pipe()
	s := &mcServer{t: r.t, in: pw, out: &mcOut{resp: map[int]chan map[string]any{}}, stderr: &bytes.Buffer{}, done: make(chan int, 1), nextID: 10}
	args := append([]string{"--data-dir", r.dataDir}, extra...)
	go func() { s.done <- run(context.Background(), args, noEnv, pr, s.out, s.stderr) }()
	for _, f := range strings.SplitAfter(initFrames, "\n") {
		if f != "" {
			io.WriteString(pw, f)
		}
	}
	s.resp(2)
	return s
}

func (s *mcServer) resp(id int) map[string]any {
	s.t.Helper()
	s.out.mu.Lock()
	c := s.out.ch(id)
	s.out.mu.Unlock()
	select {
	case m := <-c:
		return m
	case <-time.After(15 * time.Second):
		s.t.Fatalf("no response for id %d", id)
		return nil
	}
}

func (s *mcServer) tools() map[string]map[string]any {
	s.t.Helper()
	s.nextID++
	id := s.nextID
	io.WriteString(s.in, fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/list"}`+"\n", id))
	out := map[string]map[string]any{}
	for _, tool := range s.resp(id)["result"].(map[string]any)["tools"].([]any) {
		m := tool.(map[string]any)
		out[m["name"].(string)] = m
	}
	return out
}

func (s *mcServer) send(tool, args string) int {
	s.nextID++
	id := s.nextID
	io.WriteString(s.in, fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":%q,"arguments":%s}}`+"\n", id, tool, args))
	return id
}

type mcResult struct {
	data  map[string]any
	isErr bool
	raw   string
}

func (r mcResult) state() string { s, _ := r.data["state"].(string); return s }

func (r mcResult) code() string {
	e, _ := r.data["error"].(map[string]any)
	c, _ := e["code"].(string)
	return c
}

func (s *mcServer) wait(id int) mcResult {
	s.t.Helper()
	m := s.resp(id)
	res, ok := m["result"].(map[string]any)
	if !ok {
		s.t.Fatalf("no result in %v", m)
	}
	sc, _ := res["structuredContent"].(map[string]any)
	b, _ := json.Marshal(res)
	return mcResult{data: sc, isErr: res["isError"] == true, raw: string(b)}
}

func (s *mcServer) call(tool, args string) mcResult { s.t.Helper(); return s.wait(s.send(tool, args)) }

func (s *mcServer) close() {
	s.t.Helper()
	s.in.Close()
	select {
	case code := <-s.done:
		if code != 0 {
			s.t.Fatalf("exit %d: %s", code, s.stderr.String())
		}
	case <-time.After(15 * time.Second):
		s.t.Fatal("server did not stop")
	}
}

// listedTools returns the tool names of the tools/list response (id 2) in a decoded frame map.
func listedTools(t *testing.T, resp map[int]map[string]any) []string {
	t.Helper()
	var names []string
	for _, tool := range resp[2]["result"].(map[string]any)["tools"].([]any) {
		names = append(names, tool.(map[string]any)["name"].(string))
	}
	return names
}
