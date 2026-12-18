import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { EXTRACT_TIMEOUT_MS, MAX_SOURCE_CHARS, mergeExtraction, parseExtraction, RecipeExtractorContext, type ReviewSummary } from './recipeImport'
import type { RecipeFormValues } from './recipeForm'

type Phase = { name: 'idle' } | { name: 'loading' } | { name: 'error'; message: string } | { name: 'review'; summary: ReviewSummary }

/** Optional "Paste a recipe" section of the NEW-recipe editor. Fills empty fields only; never saves. */
export function RecipePaste({ getValues, setValues, disabled, onDirtyChange }: { getValues: () => RecipeFormValues; setValues: (values: RecipeFormValues) => void; disabled: boolean; onDirtyChange: (dirty: boolean) => void }) {
  const { extract, accountId } = useContext(RecipeExtractorContext)
  const accountRef = useRef(accountId)
  const extractorRef = useRef(extract)
  const disabledRef = useRef(disabled)
  useLayoutEffect(() => { accountRef.current = accountId; extractorRef.current = extract; disabledRef.current = disabled }, [accountId, extract, disabled])
  const [text, setText] = useState('')
  const [phase, setPhase] = useState<Phase>({ name: 'idle' })
  const controller = useRef<AbortController | null>(null)
  const active = useRef(true)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false; controller.current?.abort() }
  }, [accountId, extract])

  const start = async () => {
    if (disabledRef.current || controller.current) return // one request per explicit click
    if (!text.trim()) return setPhase({ name: 'error', message: 'Paste some recipe text first.' })
    if (text.length > MAX_SOURCE_CHARS) return setPhase({ name: 'error', message: `That text is too long (limit ${MAX_SOURCE_CHARS} characters). Paste a shorter recipe; nothing was sent.` })
    const own = new AbortController()
    controller.current = own
    const startedFor = accountId
    setPhase({ name: 'loading' })
    let outcome
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = new Promise<never>((_, reject) => {
      own.signal.addEventListener('abort', () => reject(new Error('aborted')))
      timer = setTimeout(() => { own.abort(); reject(new Error('timeout')) }, EXTRACT_TIMEOUT_MS)
    })
    stop.catch(() => undefined)
    try { outcome = parseExtraction(await Promise.race([extract(text, { signal: own.signal, accountId }), stop])) } catch { outcome = { kind: 'error' as const } } finally { clearTimeout(timer) }
    if (!active.current || controller.current !== own) return // cancelled or unmounted
    controller.current = null
    if (accountRef.current !== startedFor || extractorRef.current !== extract) return setPhase({ name: 'idle' })
    if (disabledRef.current) return setPhase({ name: 'error', message: 'The form is locked for saving, so nothing was filled.' })
    if (outcome.kind === 'refused') return setPhase({ name: 'error', message: 'This text could not be read as a recipe. Your text is still here; nothing was filled.' })
    if (outcome.kind === 'error') return setPhase({ name: 'error', message: 'Fill recipe is not available (or returned something unusable). Your text is still here; nothing was filled. Fill the form by hand.' })
    const { values, summary } = mergeExtraction(getValues(), outcome.recipe)
    setValues(values)
    setPhase({ name: 'review', summary })
  }
  const cancel = () => { controller.current?.abort(); controller.current = null; setPhase({ name: 'idle' }) }
  const loading = phase.name === 'loading'

  return <details className="rx-section rx-paste">
    <summary>Paste a recipe (optional)</summary>
    <div className="rx-field">
      <label htmlFor="paste-source">Recipe text</label>
      <textarea id="paste-source" rows={8} value={text} onChange={(event) => { cancel(); setText(event.target.value); onDirtyChange(event.target.value.trim().length > 0) }} aria-describedby="paste-hint" />
      <p id="paste-hint" className="rx-hint">Only empty fields are filled; what you have typed is kept. Nothing is saved until you press Save recipe.</p>
    </div>
    <div className="button-row">
      <button type="button" className="button button--green rx-button" disabled={disabled} aria-disabled={loading || disabled} onClick={() => void start()}>{loading ? 'Filling…' : 'Fill recipe form'}</button>
      {loading && <button type="button" className="button button--paper rx-button" onClick={cancel}>Cancel fill</button>}
    </div>
    <div role="status" aria-live="polite">{loading ? <p className="rx-hint">Reading the pasted text…</p> : phase.name === 'review' ? <p className="rx-hint">Recipe fields are ready to review before saving.</p> : null}</div>
    {phase.name === 'error' && <p role="alert" className="field-error">{phase.message}</p>}
    {phase.name === 'review' && <div className="inline-note" role="region" aria-label="Review filled recipe">
      <h2>Review before saving</h2>
      {([['Filled', phase.summary.filled], ['Kept as is', phase.summary.kept], ['Missing — fill in yourself', phase.summary.missing], ['Source wording not representable in the form', phase.summary.notes]] as const).map(([title, items]) => items.length > 0 && <div key={title}><strong>{title}</strong><ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul></div>)}
    </div>}
  </details>
}
