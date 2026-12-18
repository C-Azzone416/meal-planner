import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'

/** Move focus to the page's h1 (the first h1 in <main>, else the first on the page). */
export function focusPageHeading(root: ParentNode = document): boolean {
  const heading = root.querySelector<HTMLElement>('main h1') ?? root.querySelector<HTMLElement>('h1')
  if (!heading) return false
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1')
  heading.focus({ preventScroll: true })
  return true
}

function isEditingField(el: Element | null): boolean {
  return el instanceof HTMLElement && (el.isContentEditable || el.matches('input, textarea, select'))
}

/**
 * Focus the page h1 after each route change (not on first load, which would steal focus
 * from the browser's own initial focus). Mount once inside the Router, after the routed content.
 */
export function useFocusHeadingOnRouteChange(): void {
  const { pathname } = useLocation()
  const previous = useRef(pathname)
  useEffect(() => {
    if (previous.current === pathname) return
    previous.current = pathname
    // If focus moves somewhere on its own after the route change (the user or assistive tech
    // tabbed/clicked into a field before the frame ran), keep it there instead of yanking it
    // to the heading mid-interaction. Programmatic focus of the heading itself is not counted.
    let focusMoved = false
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (target instanceof Element && target.matches('h1')) return
      focusMoved = true
    }
    document.addEventListener('focusin', onFocusIn, true)
    const frame = requestAnimationFrame(() => {
      document.removeEventListener('focusin', onFocusIn, true)
      if (!focusMoved && !isEditingField(document.activeElement)) focusPageHeading()
    })
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('focusin', onFocusIn, true)
    }
  }, [pathname])
}

export function RouteFocus() {
  useFocusHeadingOnRouteChange()
  return null
}
