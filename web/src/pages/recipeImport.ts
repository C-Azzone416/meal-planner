/** Mock-first "Paste a recipe" contract: untrusted extraction result -> validated -> empty-only merge into the form. */
import { createContext } from 'react'
import { blankRow, emptyForm, type CookRow, type IngredientRow, type RecipeFormValues } from './recipeForm'

export const MAX_SOURCE_CHARS = 8000
const MAX_ITEMS = 40
const MAX_TEXT = 500

export interface ExtractedRecipe {
  title: string | null
  servings: number | null
  activeMinutes: number | null
  totalMinutes: number | null
  /** quantity is null whenever the source amount is not a single number (range, fraction text, "to taste"); `note` keeps the source wording. */
  ingredients: { name: string; quantity: number | null; unit: string; note: string }[]
  steps: string[]
  notes: string[]
}

export type ExtractOutcome = { kind: 'ok'; recipe: ExtractedRecipe } | { kind: 'refused' } | { kind: 'error' }
/** Injected provider. The deployed default fails closed; tests inject synthetic ones. Must honour `signal`. */
export type RecipeExtractor = (text: string, ctx: { signal: AbortSignal; accountId: string }) => Promise<unknown>

export const unavailableExtractor: RecipeExtractor = () => Promise.reject(new Error('unavailable'))
/** Dependency-injection seam only (tests / a future authenticated wiring). The default is inert: no request is ever made. */
export const RecipeExtractorContext = createContext<{ extract: RecipeExtractor; accountId: string }>({ extract: unavailableExtractor, accountId: '' })
export const EXTRACT_TIMEOUT_MS = 30_000

const str = (value: unknown, max = MAX_TEXT) => typeof value === 'string' && value.length <= max ? value : null
const optNum = (value: unknown, min: number, max: number, integer = true) => value === null || value === undefined ? null
  : typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value)) ? value : undefined

/** Strict parse of an untrusted response. Anything unexpected is an error; nothing is coerced. */
export function parseExtraction(raw: unknown): ExtractOutcome {
  if (typeof raw !== 'object' || raw === null) return { kind: 'error' }
  const r = raw as Record<string, unknown>
  if (r.refusal === true) return { kind: 'refused' }
  const rec = r.recipe
  if (typeof rec !== 'object' || rec === null) return { kind: 'error' }
  const x = rec as Record<string, unknown>
  const title = x.title === null || x.title === undefined ? null : str(x.title, 120)
  const servings = optNum(x.servings, 1, 12)
  const activeMinutes = optNum(x.activeMinutes, 1, 600)
  const totalMinutes = optNum(x.totalMinutes, 1, 600)
  if (x.title != null && title === null) return { kind: 'error' }
  if (servings === undefined || activeMinutes === undefined || totalMinutes === undefined) return { kind: 'error' }
  if (!Array.isArray(x.ingredients) || !Array.isArray(x.steps) || !Array.isArray(x.notes)) return { kind: 'error' }
  if (x.ingredients.length > MAX_ITEMS || x.steps.length > MAX_ITEMS || x.notes.length > MAX_ITEMS) return { kind: 'error' }
  const ingredients: ExtractedRecipe['ingredients'] = []
  for (const item of x.ingredients) {
    const i = (item ?? {}) as Record<string, unknown>
    const name = str(i.name), unit = str(i.unit ?? '', 40), note = str(i.note ?? '')
    const quantity = optNum(i.quantity, 0.001, 100000, false)
    if (!name?.trim() || unit === null || note === null || quantity === undefined) return { kind: 'error' }
    ingredients.push({ name, quantity, unit, note })
  }
  const steps = x.steps.map((s) => str(s, 1000)), notes = x.notes.map((s) => str(s, 1000))
  if (steps.some((s) => s === null) || notes.some((s) => s === null)) return { kind: 'error' }
  return { kind: 'ok', recipe: { title, servings, activeMinutes, totalMinutes, ingredients, steps: steps as string[], notes: notes as string[] } }
}

export interface ReviewSummary { filled: string[]; kept: string[]; missing: string[]; notes: string[] }

const blankIngredient = (row: IngredientRow) => !row.name.trim() && !row.quantity.trim() && !row.unit.trim() && row.aisle === defaultAisle && !row.isPantry && row.originalQuantity === undefined
const defaultAisle = emptyForm().ingredients[0].aisle
const fmt = (n: number) => String(n)

/** Fill only empty fields; every skipped source value is reported so nothing is silently dropped. */
export function mergeExtraction(current: RecipeFormValues, data: ExtractedRecipe): { values: RecipeFormValues; summary: ReviewSummary } {
  const s: ReviewSummary = { filled: [], kept: [], missing: [], notes: [...data.notes] }
  const next: RecipeFormValues = { ...current }
  const defaults = emptyForm()

  const scalar = (label: string, key: 'title' | 'servings' | 'activeMinutes' | 'totalMinutes', source: string | null) => {
    if (source === null || !source.trim()) { if (!current[key].trim()) s.missing.push(`${label}: not in the pasted text, left blank`); else s.kept.push(`${label}: kept ${current[key]}`); return }
    if (!current[key].trim()) { next[key] = source; s.filled.push(`${label}: ${source}`) }
    else s.kept.push(`${label}: kept ${current[key]}${key === 'servings' && current[key] === defaults.servings ? ' (editor default)' : ''}; pasted text says ${source}`)
  }
  scalar('Title', 'title', data.title)
  scalar('Servings', 'servings', data.servings === null ? null : fmt(data.servings))
  scalar('Active minutes', 'activeMinutes', data.activeMinutes === null ? null : fmt(data.activeMinutes))
  scalar('Total minutes', 'totalMinutes', data.totalMinutes === null ? null : fmt(data.totalMinutes))
  if (data.activeMinutes !== null && data.totalMinutes !== null && data.totalMinutes < data.activeMinutes) s.missing.push('Review times: the source total is shorter than its hands-on time. Check both before saving.')

  if (data.ingredients.length > 0) {
    if (current.ingredients.every(blankIngredient)) {
      next.ingredients = data.ingredients.map((item) => {
        const row = blankRow('ingredients') as IngredientRow
        row.name = item.name
        if (item.quantity !== null) { row.quantity = fmt(item.quantity); row.unit = item.unit }
        if (item.quantity === null || item.note) s.notes.push(`${item.name}: ${[item.note, item.quantity === null && item.unit ? item.unit : ''].filter(Boolean).join(' ') || 'amount not given'}${item.quantity === null ? ' (quantity left blank)' : ''}`)
        return row
      })
      s.filled.push(`${data.ingredients.length} ingredient${data.ingredients.length === 1 ? '' : 's'} (aisle left at ${defaults.ingredients[0].aisle}; check each one)`)
    } else {
      s.kept.push(`Ingredients: kept your ${current.ingredients.filter((r) => !blankIngredient(r)).length} existing; ${data.ingredients.length} in the pasted text not added`)
      data.ingredients.forEach((item) => s.notes.push(`Not added: ${[item.quantity, item.unit, item.name, item.note].filter((part) => part !== null && part !== '').join(' ')}`))
    }
  } else s.missing.push('Ingredients: none found in the pasted text')

  if (data.steps.length > 0) {
    if (current.cookTonight.every((row: CookRow) => !row.text.trim() && !row.timerMinutes.trim() && row.originalTimerSeconds === undefined)) {
      data.steps.forEach((text, i) => { if (/\n/.test(text)) s.notes.push(`Step ${i + 1} had line breaks in the source; the editor shows it on one line. Original: ${JSON.stringify(text)}`) })
      next.cookTonight = data.steps.map((text) => ({ ...(blankRow('cookTonight') as CookRow), text: text.replace(/\s*\n\s*/g, ' ').trim() }))
      s.filled.push(`${data.steps.length} cook step${data.steps.length === 1 ? '' : 's'} (timers left blank)`)
    } else {
      s.kept.push(`Cook steps: kept your existing steps; ${data.steps.length} in the pasted text not added`)
      data.steps.forEach((text, index) => s.notes.push(`Step ${index + 1} not added: ${JSON.stringify(text)}`))
    }
  } else s.missing.push('Cook steps: none found in the pasted text')
  return { values: next, summary: s }
}
