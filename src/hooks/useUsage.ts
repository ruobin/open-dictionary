import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { fetchUsage, onUsageChanged, type TokenGetter, type UsageView } from '../api/usage'
import { useAccessToken } from './useAccessToken'

/**
 * The caller's usage (`GET /api/usage/me`), shared by every component that
 * shows it. Refetched when sign-in state changes and whenever a lookup
 * reports that a new word was charged.
 */

interface UsageSnapshot {
  usage: UsageView | null
  loaded: boolean
}

let snapshot: UsageSnapshot = { usage: null, loaded: false }
const subscribers = new Set<() => void>()
let inflight: Promise<void> | null = null
/** A refresh asked for while one was running; it runs next, with this getter. */
let queued: TokenGetter | null = null
let lastLoadedAt = 0
/** Sign-in state the snapshot was requested for; null before the first request. */
let requestedFor: boolean | null = null
let changeScheduled = false

function publish(next: UsageSnapshot): void {
  snapshot = next
  for (const notify of subscribers) notify()
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify)
  return () => subscribers.delete(notify)
}

function refreshUsage(getToken: TokenGetter, force: boolean): Promise<void> {
  if (inflight) {
    if (force) queued = getToken
    return inflight
  }
  // Several components mounting at once shouldn't each fetch.
  if (!force && Date.now() - lastLoadedAt < 2_000) return Promise.resolve()
  inflight = (async () => {
    let next: TokenGetter | null = getToken
    while (next) {
      queued = null
      const usage = await fetchUsage(next)
      lastLoadedAt = Date.now()
      publish({ usage, loaded: true })
      next = queued
    }
  })().finally(() => {
    inflight = null
  })
  return inflight
}

/** Every mounted component hears about a change; together they cause one refresh. */
function refreshAfterChange(getToken: TokenGetter): void {
  if (changeScheduled) return
  changeScheduled = true
  queueMicrotask(() => {
    changeScheduled = false
    void refreshUsage(getToken, true)
  })
}

export function useUsage(): UsageSnapshot & { refresh: () => Promise<void> } {
  const { getToken, authReady, isAuthenticated } = useAccessToken()
  const state = useSyncExternalStore(subscribe, () => snapshot)

  useEffect(() => {
    if (!authReady) return
    // Sign-in state changed: whatever we showed before belongs to someone else.
    const identityChanged = requestedFor !== isAuthenticated
    requestedFor = isAuthenticated
    void refreshUsage(getToken, identityChanged)
  }, [authReady, isAuthenticated, getToken])

  useEffect(() => onUsageChanged(() => refreshAfterChange(getToken)), [getToken])

  const refresh = useCallback(() => refreshUsage(getToken, true), [getToken])
  return { ...state, refresh }
}
