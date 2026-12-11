# Recipe extraction mock seam (#115)

`POST /api/recipe-extract` lets the authenticated `/recipes/new` editor exercise **Paste a recipe → Fill recipe form** in a Vercel Preview. It is a mock: no provider, key, network, database, storage or logging, so no billable call is possible. Live eligibility, quotas and providers are future #116 gates.

## Default-off flag (server-only; no deployment setting is changed by this code)

Otherwise `404 mock_disabled`, both are required:

- `VERCEL_ENV=preview` (Production and unset are always denied, even with the flag)
- `MEAL_RECIPE_IMPORT_MOCK_ENABLED=1` (exactly `1`)

## Contract

Behind `RequireUser` plus an issuer/subject check. POST, `application/json`, body exactly `{"text": "..."}`. Limits: 64 KiB body, 8000 characters, 16 KiB output, 5 s timeout, no retries. Only this exact text is accepted (anything else: `422`):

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

Response: `{"mock":true,"recipe":{...}}` in the `parseExtraction` shape, with a note that no live provider was used. Manual check: paste the fixture at `/recipes/new` and press **Fill recipe form**; any other text fills nothing.
