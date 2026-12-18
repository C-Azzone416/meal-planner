// Package mockread is a LOCAL-ONLY, DEFAULT-OFF, SYNTHETIC exact-page reader. It runs the pinned exact-link
// read flow against an in-process MOCK that is MODELLED ON the public Microsoft Graph OneNote page resource
// (it is not a recording of the live service, and nothing here shows how the live service behaves). The mock
// answers three GET routes:
//
//	GET /v1.0/me/onenote/sections/{section-id}/pages?$top=100&$select=...&$expand=parentNotebook($select=id),parentSection($select=id)
//	GET /v1.0/me/onenote/pages/{page-id}?$select=...&$expand=parentNotebook($select=id),parentSection($select=id)
//	GET /v1.0/me/onenote/pages/{page-id}/content
//
// The two metadata routes REQUIRE the exact explicit query (see protocol.go): both parents are asked for
// with $expand, and no default expansion is assumed. The mock answers any other route or query with 404.
//
// EVERYTHING returned is synthetic: every id, link, title and body comes from the fixed in-process fixtures in
// fixtures.go. This package has no HTTP client, socket, TLS, Keychain, token, file, process or Accessibility
// code of its own. Its imports are the standard library (context, encoding/json, html, regexp, sort, strings,
// sync, time, unicode/utf8) plus three pure project packages: exactlink (byte-equal link resolution),
// pageshape (the transport-free page shape rules, a new library in this repository) and macmig (only
// its pure recipe parser; macmig holds no other code, and no Accessibility or native code exists in this
// repository for it to link). The import guard test pins that allowlist. No flag, environment variable or configuration can change
// the fixed mock: the only production constructor, NewSynthetic, takes no arguments. The Transport and Auth
// interfaces are test seams for in-package tests only; there is no exported constructor that accepts them and
// no "live" mode.
//
// What it proves: that the flow refuses before any body is requested unless (1) the owner link is byte-equal
// to a link the mock's own metadata returned for exactly one page of the configured notebook and section, (2)
// that page's id is the configured expected id, (3) its title is unique in the listing (see Duplicate titles),
// (4) a fresh auth check, a fresh listing and a fresh page-metadata read still agree with the pin (id, both
// parents, both links, title, lastModifiedDateTime, auth account and session), and (5) a third auth check made
// immediately before the body request still agrees. The body is then fetched ONLY by the pinned id.
//
// lastModifiedDateTime is a TIMESTAMP, not an ETag, revision or version. This flow only observes that it
// changed between reads (code "stale"); equal values prove nothing about whether the page changed.
//
// Duplicate titles: a title shared with any other page in the configured notebook and section's listing
// refuses the read, even when the exact link is unique. The comparison is exact bytes: no case folding, no
// whitespace trimming, no fuzzy match, and no look at other sections or notebooks. Case or whitespace
// variants of a title are different titles here. A section with more than 100 pages, or a continuation, is
// refused as incomplete.
//
// What it does NOT prove: the real service's behaviour. Whether Microsoft's service gives the same metadata
// atomically with the body, whether the owner's copied link is byte-equal to a server link, whether a real
// page move between the metadata read and the body read can be observed, and whether the live responses carry
// these fields under this query are all UNPROVEN here. A mock cannot show them. Nothing in this package is live
// authorization or evidence about the live service. Any live reader would be a separate, separately reviewed
// change that must decide the page-containment question afresh instead of inheriting this flow.
package mockread
