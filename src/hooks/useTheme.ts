import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

export type ThemeChoice = 'light' | 'dark' | 'system'

const STORAGE_KEY = 'theme'

function readStored(): ThemeChoice {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    if (v === 'light' || v === 'dark' || v === 'system') return v
  } catch {
    // localStorage unavailable — fall through to system default
  }
  return 'system'
}

// The choice is shared: the header renders one toggle for wide screens and one
// for narrow screens, and both must agree. So it lives outside the components.
let currentChoice: ThemeChoice = readStored()
const subscribers = new Set<() => void>()

function subscribe(notify: () => void): () => void {
  subscribers.add(notify)
  return () => subscribers.delete(notify)
}

/**
 * Only set an explicit attribute when the user has chosen: leaving it unset
 * lets the CSS media query drive the default (no flash on first paint, and it
 * tracks OS theme changes live).
 */
function applyChoice(choice: ThemeChoice): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (choice === 'system') root.removeAttribute('data-theme')
  else root.setAttribute('data-theme', choice)
}

applyChoice(currentChoice)

function setChoice(next: ThemeChoice): void {
  currentChoice = next
  applyChoice(next)
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch {
    // ignore write failure
  }
  for (const notify of subscribers) notify()
}

function usePrefersDark(): boolean {
  const [dark, setDark] = useState(() =>
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (): void => setDark(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return dark
}

export function useTheme() {
  const choice = useSyncExternalStore(subscribe, () => currentChoice)
  const prefersDark = usePrefersDark()
  const resolved: 'light' | 'dark' = choice === 'system' ? (prefersDark ? 'dark' : 'light') : choice

  // Toggle explicit themes only. From system, go straight to the opposite
  // visual state, so a click always changes something.
  const cycle = useCallback(() => setChoice(resolved === 'dark' ? 'light' : 'dark'), [resolved])

  return { choice, resolved, setChoice, cycle }
}
