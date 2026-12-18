#!/usr/bin/env python3
"""Deterministic local demo client for the SYNTHETIC OneNote mock tools of mealplanner-mcp.

Run:  python3 -I tools/onenote-mock-demo/demo.py --binary /path/to/mealplanner-mcp --workdir /path/to/NEW/empty/dir

It launches the given binary (stdio only) with the fixed flag --onenote-mock, speaks newline-delimited
JSON-RPC, sends one request at a time and waits for its response before the next (response-gated), and prints
PASS/FAIL per case, the request counts the mock reports, and the SYNTHETIC result. It makes no network call,
runs no other command and reads no file except the --binary it is told to execute. Everything it shows is
fixed synthetic mock data; nothing here is OneNote, Microsoft Graph or a real recipe.
"""
import argparse, json, os, select, subprocess, sys, time

CASES = {  # case -> (expected error suffix or None for success, expected body requests)
    "positive": (None, 1), "auth_denied": ("auth_denied", 0), "wrong_account": ("wrong_account", 0),
    "session_changed": ("session_changed", 0), "session_changed_before_body": ("session_changed", 0), "wrong_expected_page": ("wrong_page", 0),
    "duplicate_title": ("duplicate_title", 0), "duplicate_link": ("ambiguous_match", 0),
    "duplicate_id": ("list_invalid", 0), "empty_id": ("list_invalid", 0), "missing_field": ("list_invalid", 0),
    "cross_notebook": ("wrong_scope", 0), "cross_section": ("wrong_scope", 0),
    "list_incomplete": ("list_incomplete", 0), "unknown_link": ("no_match", 0),
    "moved_after_list": ("moved", 0), "moved_at_metadata": ("moved", 0), "stale_last_modified": ("stale", 0),
    "link_changed": ("moved", 0), "metadata_id_mismatch": ("wrong_page", 0),
    "content_not_found": ("content_unavailable", 1), "content_wrong_type": ("content_invalid", 1),
    "not_a_recipe": ("not_normalizable", 1),
}
DEFAULT_SIX = {"draft_create", "draft_get", "draft_list", "draft_update", "draft_validate", "server_status"}
MOCK_TOOLS = {"onenote_mock_status", "onenote_mock_read_page"}
failures = []


def check(ok, label, detail=""):
    print(("PASS " if ok else "FAIL ") + label + ((" -- " + detail) if detail and not ok else ""))
    if not ok:
        failures.append(label)


class Session:
    def __init__(self, binary, datadir, flags):
        os.makedirs(datadir, exist_ok=False)
        self.p = subprocess.Popen([binary, "--data-dir", datadir] + flags, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        self.buf = b""
        self.nid = 0
        self.rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "mock-demo", "version": "0"}})
        self.p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')

    def rpc(self, method, params=None):
        self.nid += 1
        req = {"jsonrpc": "2.0", "id": self.nid, "method": method}
        if params is not None:
            req["params"] = params
        self.p.stdin.write((json.dumps(req) + "\n").encode())
        end = time.time() + 15
        while True:
            while b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                m = json.loads(line)
                if m.get("id") == self.nid:
                    return m
                raise SystemExit("FAIL unexpected frame order: %r" % list(m)[:3])
            left = end - time.time()
            if left <= 0 or not select.select([self.p.stdout], [], [], left)[0]:
                raise SystemExit("FAIL timeout waiting for response %d" % self.nid)
            chunk = os.read(self.p.stdout.fileno(), 65536)
            if not chunk:
                raise SystemExit("FAIL server closed stdout")
            self.buf += chunk

    def tools(self):
        return {t["name"]: t for t in self.rpc("tools/list", {})["result"]["tools"]}

    def call(self, name, args):
        r = self.rpc("tools/call", {"name": name, "arguments": args})["result"]
        return r.get("isError", False), r["structuredContent"]

    def close(self):
        self.p.stdin.close()
        try:
            return self.p.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.p.kill()
            return -9


def run_case(s, case):
    exp, body = CASES[case]
    is_err, data = s.call("onenote_mock_read_page", {"case": case})
    code = data.get("error", {}).get("code", "") if is_err else ""
    ok = (not is_err) if exp is None else (is_err and code == "onenote_mock_" + exp)
    return ok, is_err, code, data


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", required=True)
    ap.add_argument("--workdir", required=True, help="a NEW directory; one fresh data dir per session is created inside")
    a = ap.parse_args()
    os.makedirs(a.workdir, exist_ok=False)
    wd = lambda n: os.path.join(a.workdir, n)

    print("== default (no flag): the six local tools only")
    s = Session(a.binary, wd("default"), [])
    names = set(s.tools())
    check(names == DEFAULT_SIX, "default tools/list is the six", str(sorted(names)))
    check(s.close() == 0, "default session exits 0 on EOF")

    print("== --onenote-mock: tools/list advertises the two SYNTHETIC mock tools")
    s = Session(a.binary, wd("all-cases"), ["--onenote-mock"])
    names = set(s.tools())
    check(names == DEFAULT_SIX | MOCK_TOOLS, "opted-in tools/list is six + two mock tools", str(sorted(names)))
    is_err, st = s.call("onenote_mock_status", {})
    check(not is_err and st["synthetic"] is True and st["mock"] is True and st["cases"] == [], "status starts empty and says SYNTHETIC mock")
    print("   status.network:", st["network"])

    print("== every fixture case (%d) in ONE session (response-gated)" % len(CASES))
    for case in CASES:
        ok, is_err, code, data = run_case(s, case)
        check(ok, "case %-22s -> %s" % (case, "ok (SYNTHETIC recipe)" if not is_err else code.replace("onenote_mock_", "refused:")))
        if case == "positive" and not is_err:
            rec = data["page"]["recipe"]
            print("   SYNTHETIC MOCK RESULT: title=%r yield=%r (literal)" % (rec["title"], rec["yield"]))
            for i in rec["ingredients"]:
                print("     ingredient raw=%r quantity=%r unit=%r qualifier=%r" % (i["raw"], i["quantity"], i["unit"], i["qualifier"]))
            print("     steps=%d notes=%r" % (len(rec["steps"]), rec["notes"]))
            check(data["synthetic"] and data["mock"] and data["untrusted_content"] and not data["persisted"],
                  "positive result is marked synthetic, mock, untrusted and not persisted")
            check("SYNTHETIC MOCK" in data["notice"], "result carries the SYNTHETIC MOCK notice")
    is_err, st = s.call("onenote_mock_status", {})
    print("== mock-reported request counts per case (counts only; no body values)")
    for c in st["cases"]:
        exp_body = CASES[c["case"]][1]
        g = c["stats"]
        print("   %-22s list=%d metadata=%d body=%d other=%d outcome=%s" % (c["case"], g["list_gets"], g["metadata_gets"], g["content_gets"], g["other_gets"], c["last_outcome"]))
        check(g["content_gets"] == exp_body and g["other_gets"] == 0, "body requests for %s == %d" % (c["case"], exp_body))
    check(len(st["cases"]) == len(CASES), "status lists every case")
    is_err, dl = s.call("draft_list", {})
    check(not is_err and dl["drafts"] == [], "no draft was created or saved")
    check(s.close() == 0, "all-cases session exits 0 on EOF")

    print("== fresh sessions: one case each (counts start at zero every time)")
    for case in ("positive", "wrong_expected_page", "duplicate_title", "moved_after_list", "auth_denied"):
        s = Session(a.binary, wd("fresh-" + case), ["--onenote-mock"])
        ok, is_err, code, _ = run_case(s, case)
        _, st = s.call("onenote_mock_status", {})
        c = st["cases"][0]
        check(ok and len(st["cases"]) == 1 and c["stats"]["content_gets"] == CASES[case][1], "fresh session %-20s body requests=%d" % (case, c["stats"]["content_gets"]))
        check(s.close() == 0, "fresh session %s exits 0 on EOF" % case)

    print("== arguments: unknown case, real-looking link and extra properties refuse")
    s = Session(a.binary, wd("args"), ["--onenote-mock"])
    for label, args in (("unknown case", {"case": "live"}), ("extra property id", {"case": "positive", "id": "1-ABCDEF0123456789"}),
                        ("real-looking link", {"case": "positive", "link": "https://graph.microsoft.com/v1.0/me/onenote/pages/1-REAL"})):
        is_err, data = s.call("onenote_mock_read_page", args)
        check(is_err, "refused: " + label)
    _, st = s.call("onenote_mock_status", {})
    check(st["totals"]["content_gets"] == 0, "no body request after refused arguments")
    check(s.close() == 0, "arguments session exits 0 on EOF")

    print("== legacy OneNote flags are unsupported (fixed exit 2)")
    for flags in (["--onenote-mock", "--onenote-mac-migration"], ["--onenote-mock", "--onenote-config", "/nonexistent/x.json"]):
        r = subprocess.run([a.binary, "--data-dir", wd("excl-%d" % len(flags))] + flags, stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
        check(r.returncode == 2, "exit 2 for " + " ".join(flags))

    print("ALL PASS" if not failures else "FAILED: %d check(s): %s" % (len(failures), failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
