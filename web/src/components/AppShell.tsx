import { FeedbackAction, FeedbackSignOut } from '../feedback/Feedback'
import type { ReactNode } from 'react'
import { NavLink, useLocation } from 'react-router-dom'
import { RecipeLoadNotice } from '../recipes/RemoteRecipes'
import { OfflineBanner } from './OfflineBanner'
import { PageErrorBoundary } from './PageErrorBoundary'
import { usePlanner } from '../planner/store'

const links = [
  { to: '/week', label: 'This week', short: 'Week' },
  { to: '/recipes', label: 'Recipes', short: 'Recipes' },
  { to: '/prep', label: 'Prep', short: 'Prep' },
  { to: '/shopping', label: 'Shopping', short: 'Shop' },
  { to: '/drafts', label: 'Drafts', short: 'Drafts' },
]

function MainLinks({ mobile = false }: { mobile?: boolean }) {
  const draftCount = usePlanner().drafts.length
  return <>{links.map((link) => {
    const count = link.to === '/drafts' ? draftCount : 0
    return (
    <NavLink key={link.to} to={link.to} className={({ isActive }) => isActive ? 'nav-link nav-link--active' : 'nav-link'}>
      <span aria-hidden="true" className="nav-symbol">{mobile ? ({ Week: '◷', Recipes: '▤', Prep: '✓', Shop: '☷', Drafts: '✎' }[link.short] ?? '•') : ''}</span>
      <span>{mobile ? link.short : link.label}</span>
      {count > 0 && <span className="nav-count" aria-label={`${count} ${count === 1 ? 'draft' : 'drafts'}`}>{count}</span>}
    </NavLink>
    )
  })}</>
}

export function AppShell({ children, onSignOut }: { children: ReactNode; onSignOut?: () => void }) {
  const { pathname } = useLocation()
  const { persistenceNotice, persistenceStatus, legacyNotice, retryPersistence } = usePlanner()
  return (
    <div className={pathname === '/week' ? 'app-shell app-shell--week' : 'app-shell'}>
      <OfflineBanner />
      {!pathname.startsWith('/recipes') && <RecipeLoadNotice />}
      {persistenceNotice && (
        <div className="reset-notice" role="alert">
          <span>{persistenceNotice}</span>
          {persistenceStatus === 'conflict'
            ? <button type="button" onClick={() => {
                if (window.confirm('Discard unsaved changes in this tab and reload the latest planner?')) window.location.reload()
              }}>Reload latest</button>
            : <button type="button" onClick={retryPersistence}>Retry saving</button>}
        </div>
      )}
      {legacyNotice && <p className="reset-notice" role="status">{legacyNotice}</p>}
      <header className="brand-row">
        <NavLink to="/week" className="wordmark">dinner, sorted.</NavLink>
        <nav className="desktop-nav" aria-label="Main navigation"><MainLinks /></nav>
        <NavLink className={({ isActive }) => isActive ? 'settings-link settings-link--active' : 'settings-link'} to="/house-rules" aria-label="House rules">⚙</NavLink>
        <FeedbackAction />{onSignOut && <FeedbackSignOut onSignOut={onSignOut} />}
      </header>
      <main className="page-stack">
        <PageErrorBoundary resetKey={pathname}>{children}</PageErrorBoundary>
      </main>
      <nav className="mobile-nav" aria-label="Main navigation"><MainLinks mobile /></nav>
    </div>
  )
}
