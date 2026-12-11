# Recipe extraction mock seam (#115) — runbook

`POST /api/recipe-extract` (`api/recipe-extract`, `hosted/recipe_extract_mock.go`) lets the authenticated `/recipes/new` editor exercise **Paste a recipe → Fill recipe form** end to end in a Vercel Preview. It is a mock only: no provider, API key, network transport, database, storage or logging exists in this code, so no billable call is possible. Live per-user eligibility, quotas and provider wiring are future #116 gates; nothing here is quota or cross-instance proof.

## Default-off flag (server-only; not set by this change)

The handler answers only when **both** hold, otherwise `404 {"error":"mock_disabled"}`:

- `VERCEL_ENV=preview` (Production, development and unset are always denied, even with the flag)
- `MEAL_RECIPE_IMPORT_MOCK_ENABLED=1` (exactly `1`; missing, `true` or anything else is off)

Enabling it in a Preview deployment is a separate owner decision. No deployment setting was changed.

## Contract

- Behind `RequireUser` plus a second check for a verified issuer and subject. POST only, `Content-Type: application/json`, body exactly `{"text": "..."}` (unknown fields, trailing data and non-string text are rejected). Limits: 64 KiB body, 8000 characters, 16 KiB output, 5 s timeout. No retries.
- Only this exact synthetic text is accepted; anything else is `422 unrecognized_mock_text`:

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

- Response: `{"mock":true,"recipe":{...}}` in the `recipeImport` `parseExtraction` shape (title, servings 4, active 10, total 20, flour 2 cups, milk 1 cup, egg 1, salt with note "to taste" and no quantity, two steps) with a note stating that no live provider was used.
- Other statuses: 401 (no identity), 405, 415, 400, 413, 502, 504. The editor reports any of them as "not available" and fills nothing.

## Manual Preview check (once the owner enables the flag)

Sign in, open `/recipes/new`, paste the fixture, press **Fill recipe form**, and confirm the fields above and the mock note. Paste any other text and confirm nothing is filled. With the flag off, expect the unavailable message.
