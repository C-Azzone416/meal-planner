# Paste a recipe (#115) — mock-only slice

The NEW-recipe editor has an optional, collapsed **Paste a recipe** section with an explicit **Fill recipe form** action. It fills empty fields only, never saves, and never runs in edit mode.

- **No live provider.** The extractor is an injected dependency (`RecipeExtractorContext` in `web/src/pages/recipeImport.ts`). The shipped default is inert: it makes no request and the UI reports that fill is not available. There is no backend handler, key, environment flag, query/localStorage/global switch, or fallback.
- Mock extractors exist only in tests (synthetic data). The response contract is validated strictly (`parseExtraction`); unsupported or malformed values are rejected, never coerced.
- A live provider is out of scope here. It requires per-user delegated eligibility, consent and credentials owned by #116, plus its own security review. No shared or owner key may ever be used.
- Source wording the form cannot represent (ranges, "to taste", notes) appears in the review summary and the field stays blank.
