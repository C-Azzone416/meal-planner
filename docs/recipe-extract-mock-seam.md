# Recipe extraction mock seam (#115)

`POST /api/recipe-extract` lets the designated owner exercise **Paste a recipe → Fill recipe form** at `/recipes/new` using one synthetic fixture. No provider, OAuth activation, API key, fallback or billable call is involved. The mock stores only an attempt counter. It never logs pasted text or writes recipes. #116 and any live integration remain separate decisions.

## Candidate build and release gates

Leave the feature off until the exact candidate has cleared trusted source validation, locked CI and independent review, and Caroline has approved a protected private Preview route. Verify deployment protection separately. The Preview environment label alone cannot prove it. Never merge to obtain this evidence.

The approved candidate harness must explicitly select Vite mode `--mode recipe-import-mock` for the web build. This mode contains no account information or credentials. Ordinary builds keep the extraction client disconnected, even on **Fill recipe form**. In mock mode only the exact fixture below can trigger a request. The client accepts a result only when the response includes the boolean `mock: true`. The build mode grants no server access.

The endpoint requires all of the following server-side settings on that protected candidate only. No deployment or settings changes are included here.

- `VERCEL_ENV=preview` from the hosting platform.
- `MEAL_RECIPE_IMPORT_MOCK_OWNER_ISSUER` and `MEAL_RECIPE_IMPORT_MOCK_OWNER_SUBJECT` from Caroline's verified Preview Meal Planner identity. The authorized operator must confirm the issuer and account ID with the existing auth service, then supply both privately. Use the exact issuer and subject that own recipes. Do not copy tokens, IDs or emails into code, reports, client variables or request bodies.
- `MEAL_RECIPE_IMPORT_MOCK_ENABLED=1` exactly, enabled last and removed after the private exercise.

The ordinary `RequireUser` policy must succeed first. A signed-out request gets 401. Missing or padded owner configuration and any disabled environment get 404. A different authorized account gets 403. These cases consume no attempts and invoke no extractor.

## Shared cap

All instances must use the same isolated database dedicated to this protected Preview exercise, with synthetic data only. Keep it separate from Production and other Preview data. The proposed `hosted/migrations/009_recipe_extract_mock.sql` (numbered after 008; it needs the schema and ledger from 001) is an explicit, separately reviewed migration-owner operation. It creates only the budget table and one `schema_migrations` row (version 9) and contains no GRANT or runtime grant. Its presence in the reviewed source inventory binds a file hash only: it is NOT evidence that it was applied anywhere and NOT an approval to apply it, and no application or deployment job applies it (ephemeral CI integration fixtures may execute it in disposable test databases only). Without an approved schema and existing access to read and update the counter, keep the feature disabled. The handler never provisions tables, grants permissions or resets the budget.

The fixed allowance is **three attempts total** for this exercise, including concurrent requests, cold starts and redeploys. Only a validated owner request with the exact fixture can reserve a slot. A row lock serializes reservations and the transaction must commit before extraction. There is no automatic refill or refund. Exhaustion returns 429. An unavailable database, missing table or row, or uncertain commit returns 503. Neither invokes the mock. The counter carries no identity, source or recipe data.

## Contract

Send a POST with `application/json` and body `{"text": "..."}`. Limits are 64 KiB for the body, 8000 characters for the text, 16 KiB for the output and 5 seconds for reservation and extraction. The client makes no retries. The editor rejects any other text locally. A direct API request with different valid text returns 422 without consuming an attempt. Copy this exact fixture without a trailing newline.

```
Synthetic Test Pancakes
Serves 4. Active 10 minutes, total 20 minutes.
Ingredients:
- 2 cups flour
- 1 cup milk
- 1 egg
- salt, to taste
Steps:
1. Whisk the flour, milk and egg.
2. Cook spoonfuls on a hot pan until golden.
Synthetic fixture for mock testing only.
```

The result is `{"mock":true,"recipe":{...}}` in the `parseExtraction` shape, with a note that no live provider was used.

## Evidence to collect

1. The local signed-fixture tests explicitly allowlist two synthetic app accounts. They check the fixture owner, the second member, an unlisted account and signed-out requests. The disposable loopback PostgreSQL integration test sends 20 concurrent requests through two pools and expects 3 successes, 17 exhausted responses, exactly 3 mock calls and 0 recipe or receipt rows.
2. In the approved protected Preview only, verify the immutable candidate SHA, database isolation and explicit test-account allowlist first. Record synthetic outcomes for signed-out (401), unlisted (401), separate allowlisted member (403) and owner (200) sessions. Confirm 0 invocations for denied requests. Pre-fill a title and press **Fill recipe form** as owner. Confirm 1 mock result, the original title, filled empty fields and 0 recipe mutations. Only **Save recipe** should issue a single create.
3. With the remaining two attempts, exercise concurrent owner requests and verify at most two additional results. Confirm further requests fail closed. Record counts only, keeping reservation counts separate from confirmed results if any request times out. Leave live provider access off.
