# Historical Preview readiness candidate: activation held

This candidate implements a clean postbuild runtime/catalog gate. It does not
create database roles, apply migrations, set credentials or enable a live app.
Those steps require owner confirmation. Production is unsupported.

**Current standing policy:** real `FRAMEBRIAR_CREDENTIAL_KEYS` values belong only
in Production Sensitive runtime configuration, created and pasted privately by
Caroline or Bagel. Preview feedback stays off. This candidate assumes enabled
Preview feedback (`feedback: true`) and therefore cannot be activated as written.
The configuration below records its source/test contract, not current setup
instructions. Do not provision its secrets, change a pin, run an inspection or
deploy from this checklist. A separately reviewed compatible readiness design
and Bagel's target-specific records are still required; no existing gate is waived.

## Protected configuration

In the existing main-only, owner-approved `framebriar-ci` environment:

- Secret `FRAMEBRIAR_PREVIEW_CATALOG_DATABASE_URL`: a dedicated catalog inspector's
  PostgreSQL URI, exact verified endpoint/database/role, port 5432 and only
  `sslmode=verify-full`. Never use the migrator or recipe runtime credential.
- Variable `FRAMEBRIAR_PREVIEW_PROVIDER_MAP`: JSON with exactly `version: 1`,
  `target: "preview"`, `vercelProjectId`, `neonProjectId`, `neonBranchId`,
  `endpointHost`, `databaseName`, `inspectorRole`, `recipeRuntimeRole`,
  `feedbackRuntimeRole`, `postgresMajor: 18`, `feedback: true`, `draft: false`.
- `VERCEL_PROJECT_ID` must resolve to the same project as the Preview environment.

An owner must verify the full endpoint-to-project/branch mapping using Neon,
not infer it from SQL database/role names. TLS verifies that exact endpoint;
this mapping is the separately approved provider identity. Unknown/missing
configuration fails closed. Hostname, roles and database are metadata, not
substitutes for authentication. No broad provider-admin API token is required.

The proposed inspector gets explicit LOGIN and CONNECT only. Verify its effective
PUBLIC and inherited privileges too. The adapter compares its own effective
privileges against the disposable-database baseline, including absence of table
access and role memberships. PostgreSQL's default PUBLIC TEMPORARY and public
schema USAGE are recorded in that baseline, not misrepresented as absent.

## Superseded runtime assumptions

The original candidate required a separate feedback role and an enabled Preview
runtime. Its instruction to put an encryption key in Preview is superseded and
must not be followed. Keep feedback and draft ingestion disabled. Any future
readiness revision must preserve exact source/project identity, least-privilege
roles, names-only placeholder checks and immutable build provenance without
introducing a real Preview credential key. See the [current setup runbook](framebriar.md).

Placeholder checks confirm configured secret names/type only; they do not prove
the hidden connection uses the inspected branch/role or that the key is valid.
These checks are not operational acceptance or authority to obtain a real receipt.

## Implemented boundaries

1. Full backend/frontend checks and compilation run without runtime credentials.
2. A fresh postbuild `runtime-check` job in the Preview environment pulls provider
   configuration with the existing Vercel token, checks fixed public settings and
   secret placeholders, binds the actual project ID, emits only a digest/time/ID,
   and deletes pulled values. No target code runs there.
3. A separate protected `readiness` job checks exact source migration bytes without
   executing them. It runs only the fixed trusted read-only SQL through psql with
   a minimal environment, verified TLS, no inherited PGOPTIONS/.pgpass, bounded
   stdout/timeouts, and generic errors. It checks PostgreSQL major, its own
   effective privileges, and both runtime roles' reviewed schema/grants.
4. Record and digest come directly from that clean job's outputs. The clean
   deployment consumer reconstructs the approved plan from trusted policy and
   those protected map outputs, rechecks exact migration bytes and project,
   requires the record and runtime observation to be younger than 15 minutes,
   and only then allows the prebuilt Preview deployment.

Schema/configuration can change after observation; these are fresh bounded checks,
not a transactional lock spanning deployment. Reinspect after any role, schema,
provider mapping or runtime configuration change. If owner approval or runner
queuing exceeds the 15-minute window, rerun the protected workflow with fresh
observations rather than extending or bypassing the expiry.

## Baseline provenance and limits

`readiness-baseline-pg18.json` was generated from the exact reviewed
migration inventory in `readiness-migration-hashes.json`, using a disposable
Unix-socket-only PostgreSQL 18 cluster and explicit intended least-privilege grants.
Only `databaseName` and `runtimeRole` are replaced by reviewed map values before
hashing. All remaining schema/effective-grant details must match exactly. It is
not a snapshot copied from a live database and cannot approve unknown migration
bytes. Baseline regeneration is an offline development tool, never run beside a
real credential. See `generate-readiness-baseline.mjs` for reproducibility.

A provider-specific extension/default difference fails closed and requires review;
it must not be fixed by accepting whatever live snapshot appears. The contract is
not a comprehensive proof of every PostgreSQL/extension behavior. Only PG18 is
currently exercised end-to-end by this adapter. The underlying SQL's wider
version parsing does not expand the adapter's approved baseline.

## Verification still required

This historical candidate remains unactivated. A revised design compatible with
disabled Preview feedback needs independent review, exact-head CI and the existing
owner/provider/database gates before any operational use. Real Framebriar sending
is checked only after an explicitly approved Production deployment, with one
notes-only report from an existing authorized account. No local fixture result
claims that those live steps passed.

The PostgreSQL 18 fixture requires opt-in `READINESS_PG_BIN` and is not exercised
by ordinary CI; synthetic contract/adapter tests run there. Any live Neon
inspection and authenticated app verification belong to a future compatible,
separately reviewed design and its explicit owner gates. They cannot activate
this historical candidate.
