# Planner store

The client-side data layer for the preview web app. Planning pages read and write through `usePlanner()`; never import `data/sampleData.ts`. Manual recipe forms use the authenticated recipe API through `recipes/RemoteRecipes.tsx`. Hosted recipes are a read-through overlay passed to `PlannerProvider.externalRecipes`, not copied into browser recipe storage. Product rules live in [`docs/ux-decisions.md`](../../../docs/ux-decisions.md) (§0–§3).

```tsx
const { plan, recipes, shopping, prep, summary, fillWeek, undoInfo, undo } = usePlanner()
```

`PlannerProvider` mounts only inside the authenticated route shell, keyed by the provider user ID. It remounts on an account change and unmounts on sign-out/session expiry. In tests wrap with `<PlannerProvider storage={null} random={mulberry32(1)}>`, or pass an in-memory `StorageLike`.

## Files

| File | What |
| --- | --- |
| `types.ts` | Domain types (`Recipe`, `Draft`, `Night`, `WeekPlan`, progress maps, `HouseRules`…), `DAY_NAMES`, `AISLES`. Days are `0 = Sunday … 6 = Saturday`. |
| `seed.ts` | `createSeedState()`: 8 recipes, 2 drafts, Mon/Wed/Thu plan, some prep done, olive oil running low. |
| `store.tsx` | `PlannerProvider`, `usePlanner()`, and the `PlannerActions` / `PlannerApi` interfaces (the JSDoc there is the action reference). |
| `reducer.ts` | Pure reducer. Random choices arrive as seeds (drawn once per action), so it is safe under StrictMode. |
| `plan.ts` | Pure plan operations (fill, surprise, move, skip, pin, servings, undo) + `mulberry32` seedable RNG. |
| `derive.ts` | Pure derivations: `deriveShopping`, `derivePrep`, `derivePantry`, `deriveNightWarnings`, `planSummary`. |
| `persist.ts` | Account-scoped localStorage keys (`{version, state}`), validation, save-failure reporting and legacy-data preservation. |
| `keys.ts`, `format.ts` | Stable keys (`shoppingKey`, `prepKey`), ids, quantity/duration formatting. `uniqueId` never returns a reserved recipe id (`RESERVED_RECIPE_IDS` = `new`, `edit`, `by-id`: they are words in the `/recipes/...` URLs), so a title "New" becomes `new-2`. A recipe that already has a reserved id opens at `/recipes/by-id/<id>` (see `pages/recipePath.ts`). |
| `testing.ts` | Test helpers (`emptyWeek`, `cleanSeed`, `run`, `sequence`). |

## What `usePlanner()` returns

State: `recipes`, `drafts`, `plan` (`nights[7]` + `revision`), `houseRules`, `progress`, `proposal`, `undoInfo` (`{message, seq}` | null), `status` (`{seq, kind, text}` | null), `resetNotice`, `getRecipe(id)`, `getDraft(id)`, and raw `state`.

Derived (memoised, always consistent with the plan): `shopping`, `prep`, `pantry`, `summary`, `nightWarnings`.

### Actions

- **Recipes** — `addRecipe(newRecipe) → id`, `updateRecipe(recipe)`. Editing a planned recipe sets `status` to "This week’s shopping and prep were updated." Generate ids for new ingredients/steps with `newItemId()` from `keys.ts`.
- **Drafts** — `approveDraft(id) → recipeId | null` (null until all five guesses are confirmed), `discardDraft`, `setDraftConfirmed(id, key, bool)`, `updateDraft(id, patch)`. Drafts are a separate type and never appear in `recipes`.
- **Plan** — `fillWeek(rng?)` (fill only, up to `houseRules.targetDinners`), `proposeSurprise(day, rng?)` → `proposal`; then `keepProposal()` / `cancelProposal()` ("Try another" = call `proposeSurprise` again; it will not repeat). `moveNight(from, to)` (swaps if the target is planned), `setSkipped`, `setOpen`, `togglePin`, `setServings(day, n)` (1–12), `assignRecipe(day, recipeId, servings?)` ("Add to week"), `setHouseRules(patch)`.
- **Progress** — `toggleShoppingChecked(row.key)`, `togglePrepDone(task.key)`, `confirmPrepTopUp(task.key)`, `togglePantryLow(item.key)`, `dismissNoLongerNeeded('shopping' | 'prep', key)`.
- **Undo / status** — `undo()`, `dismissUndo()`, `clearStatus()`, `dismissResetNotice()`, `resetPreviewData()` (**confirm first**).

Refused actions (Surprise me on a pinned/skipped night, moving onto a skipped night, filling a full week…) leave the plan untouched and set `status` with the reason; render `status` in a `role="status"` region. They do not consume the undo slot.

### Undo

Every plan-changing action (fill, keep, assign, move, skip, open, pin/unpin, servings) stores the previous plan and sets `undoInfo`. Undo restores that plan and leaves later checklist edits intact. Repeated servings changes on the same night coalesce until progress changes. The provider starts the ten-second window at the action, including assignments made outside Week. Hover and focus on the Week toast pause it until both end or the toast unmounts.

### Rules worth knowing
- **A recipe can be on only one night per week.** `assignRecipe` / `keepProposal` refuse a duplicate with the status "`<title>` is already on Monday"; Plan my week and Surprise me never pick a recipe already in the week; stored data that violates it is discarded.
- **`fillOrder(plan, prepDay)`** (plan.ts) is the order open nights get dinners: Mon/Wed/Thu first, then earliest open nights, prep day last. Use it instead of re-deriving the order.
- **Hooks:** `usePlanner()` (data + actions), `usePlannerData()`, and `usePlannerActions()` (stable object; never re-renders on data changes). Exposed data is typed read-only; change it only through actions. The store copies recipes/drafts it is given, so mutating your object afterwards has no effect.
- **Keys:** `shoppingKey`, `prepKey` and `pantryLowKey` encode each part, so no name or id can collide by containing `:` or `|`. Running-low pantry rows use `pantryLowKey` (never merged with a regular row of the same word).

## Derivation rules (§3)

Shopping and prep are never stored; only progress is (`progress.shoppingChecked`, `progress.prepDone`), keyed by stable keys.

- **`shopping.rows`** — one row per normalised name + unit (`"onions"` ≡ `"Onion"`), quantity scaled by `night.servings / recipe.defaultServings` and **rounded up once on the total**: ¼ steps for measured units (cup, lb, oz, tbsp, tsp…), ½ for bunches, whole numbers otherwise. `meals` / `mealsLabel` ("chicken + chili") list which meals need it. Pantry ingredients (`isPantry`) are excluded unless marked running low, then they appear under **Pantry aisle** with `source: 'pantry-low'`.
- Shopping status can be `todo`, `checked`, `recheck` or `needs-more` (checked earlier, requirement grew; `checked` is false and `note` reads "need 1 more lb (you checked 2 lb)"). A decrease keeps it checked. A previously unspecified purchase becoming numeric uses `recheck`, keeps its unknown purchase amount, and displays unchecked without an estimated shortfall. Checking either row confirms the current total.
- While a planned recipe is unavailable, Shopping and Prep are marked `incomplete`. Both lists defer removal and dismissal until the unresolved meal loads or leaves the plan.
- **`shopping.groups`** (by aisle, `AISLES` order), **`shopping.byMeal`**, **`shopping.noLongerNeeded`** (checked rows nobody needs now; still struck-through until `dismissNoLongerNeeded`). Un-checked vanished rows leave no trace; undo or re-adding the meal re-checks them.
- **`pantry`** — the shelf: every staple in any saved recipe, with `usedBy` (this week) and `usedByRecipes`, `low`.
- **`prep.tasks`** — each planned meal’s prep-ahead steps in day order. `status`: `todo`, `done`, or `topup` (done, but servings went up since — still counted as done; `confirmPrepTopUp` records the new amount; toggling it clears it like any done task). `warning` is set when `(mealDay − prepDay) > keepsDays`: "Marinade keeps 1 day — prep it Wednesday instead". `nightWarnings[day]` repeats those per night.
- **`prep.doneNoLongerPlanned`** — done tasks whose meal was removed (kept, dismissable). `prep.totals` has task/done/minute counts.

## Persistence

`localStorage['mealplanner.preview.v1.account.' + encodeURIComponent(user.id)] = { version: 2, state: { recipes, drafts, plan, progress, pantryLow, houseRules } }`. Production always provides the authenticated ID; the unscoped default is only for isolated component/test usage. The old unscoped key is never automatically loaded or overwritten by the authenticated app: ownership cannot be proved. A visible notice explains that it is preserved separately. Any recovery/import needs an explicit ownership decision; no automatic migration is provided. Proposal, undo and status are transient. Unparseable, wrong-version (a version 1 blob included: key encoding changed in version 2) or structurally invalid data (lone UTF-16 surrogates included) is discarded: the seed is loaded, `resetNotice` is set ("We reset the preview data because it could not be read."), and the next write overwrites the bad value. There is no automatic cross-tab sync, hosted backup, or schema migration. Browser saves use an exclusive Web Lock per account key. Each save and retry compares the current stored value against this tab’s last known snapshot before writing. On conflict, the app keeps the edits visible in memory and offers a confirmed reload so users can note and reapply them. Browsers without Web Locks stay visibly unsaved. Browser clearing, storage eviction, or losing this browser can lose data. A failed write exposes `persistenceStatus: unsaved`, an app-wide warning and retry action; no page claims the data is saved then. A failed initial read blocks writes over unknown existing data, even after a retry, until reload can read the existing snapshot. Focus/session checks that discover another account force reauthentication and discard in-memory UI state.

## Payload safety
Every action is deep-cloned (`structuredClone`) before it is applied, so mutating the object you passed after the call has no effect. Every public data field and getter uses `DeepReadonly<T>`, and shared nested state and derived results are recursively frozen at runtime to protect retained references and undo snapshots. Recipes/drafts containing ill-formed text are refused with a status.

## Decisions worth knowing

- Plan my week orders extra nights: Mon/Wed/Thu if open, then the earliest open nights with the prep day (Sunday) last.
- Pins travel with a meal when it is moved or swapped; skipped nights can’t be moved onto.
- `sampleData.ts` is untouched and still feeds the pages that have not migrated yet; it will be deleted once they have.

## Hosted manual recipes

The authenticated app loads all account recipes from `/api/recipes` using cursor pagination. The auth service supplies a fresh account-matched bearer token; the server remains responsible for ownership and authorization. New recipe forms await a committed POST before navigation. Repeated clicks are blocked. An unconfirmed create locks its exact content and reuses its idempotency key for retries while the form remains open. Leaving the form after an unknown outcome discards that retry context, so check the recipe list before recreating it. Edits capture the opened revision and send it with PUT; a 409 keeps the form and offers the latest recipe in another tab instead of overwriting.

Existing local recipes, sample data and local draft approvals are not uploaded. Editing one explicitly offers **Save a copy to account**, preserving the original browser record. The recipe list and details label each source. Planning, draft review and progress remain browser-only; hosted UUID references survive plan reload even before recipe content loads. Loading/failure notices warn that derived shopping and prep may be incomplete. Resetting preview data does not delete database recipes.

Account switches remount both stores. Guards reject old token/read/write completions, including late 401 responses, so they cannot update or expire another account. Hosted content is never cached as local recipe data. Legacy unowned browser data remains preserved separately. `hosted-recipes.test.tsx` exercises the real authenticated app boundary with a fake recipe API; the original preview regression suites intentionally isolate that boundary.
