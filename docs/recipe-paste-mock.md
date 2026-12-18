# Paste a recipe (#115)

The new-recipe editor has a collapsed **Paste a recipe** section. **Fill recipe form** fills empty fields only. Typing and pasting trigger no extraction. The ordinary editor remains available, and only **Save recipe** writes a recipe.

- Ordinary builds use an inert extractor. Pressing **Fill recipe form** keeps the text local and reports that filling is unavailable.
- The [protected Preview mock candidate](recipe-extract-mock-seam.md) requires an explicit build mode and separate server authorization. The browser sends only the exact synthetic fixture and requires a response marked `mock: true`. The server independently checks the verified owner, Preview environment, feature flag, fixture and shared attempt budget.
- The editor validates the returned fields. It keeps existing entries and includes source wording it cannot represent in the review summary.
- There is no live provider, API key or fallback. Any live access requires a separate decision under #116.
