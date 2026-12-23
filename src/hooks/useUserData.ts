import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { loadUserData, saveUserData } from '../api/userData'
import type { FavoriteKey } from '../../shared/favorites'

const MAX_HISTORY = 30
const SAVE_DEBOUNCE_MS = 500

/** Newest first, one entry per word and language pair. */
function prepend(entry: FavoriteKey, list: FavoriteKey[]): FavoriteKey[] {
  const rest = list.filter(
    (x) => !(x.word === entry.word && x.sourceLang === entry.sourceLang && x.targetLang === entry.targetLang)
  )
  return [entry, ...rest].slice(0, MAX_HISTORY)
}

export function useUserData() {
  const { isAuthenticated, isLoading, getAccessTokenSilently, user } = useAuth0()
  const [history, setHistory] = useState<FavoriteKey[]>([])
  const [loaded, setLoaded] = useState(false)
  const skipNextSave = useRef(true)
  // Words looked up before the stored history arrived (oldest first). They are
  // merged into it on load, which would otherwise overwrite them.
  const historyReady = useRef(false)
  const addedBeforeLoad = useRef<FavoriteKey[]>([])
  // The save waiting for the debounce, so it can run early when the page goes away.
  const pendingSave = useRef<(() => void) | null>(null)

  const getAccessToken = useCallback(() => getAccessTokenSilently(), [getAccessTokenSilently])

  useEffect(() => {
    if (isLoading) return
    let cancelled = false
    skipNextSave.current = true
    historyReady.current = false
    setLoaded(false)
    void loadUserData({ isAuthenticated, getAccessToken }).then((stored) => {
      // On failure keep showing this visit's words, but never save them: that
      // would replace the stored history we could not read.
      if (cancelled || !stored) return
      const added = addedBeforeLoad.current
      addedBeforeLoad.current = []
      historyReady.current = true
      skipNextSave.current = added.length === 0
      setHistory(added.reduce((list, entry) => prepend(entry, list), stored.history))
      setLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [isLoading, isAuthenticated, user?.sub, getAccessToken])

  useEffect(() => {
    if (!loaded) return
    if (skipNextSave.current) {
      skipNextSave.current = false
      pendingSave.current = null
      return
    }
    const save = (): void => {
      pendingSave.current = null
      clearTimeout(timer)
      void saveUserData({ history }, { isAuthenticated, getAccessToken })
    }
    const timer = setTimeout(save, SAVE_DEBOUNCE_MS)
    pendingSave.current = save
    return () => clearTimeout(timer)
  }, [history, loaded, isAuthenticated, getAccessToken])

  // Don't lose the last change when the tab is hidden or closed, or when the
  // app switches to /admin, within the debounce. `visibilitychange` is the last
  // event mobile browsers reliably send.
  useEffect(() => {
    const flush = (): void => pendingSave.current?.()
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      flush()
    }
  }, [])

  const addToHistory = useCallback((word: string, sourceLang: string, targetLang: string) => {
    const w = word.trim().toLowerCase()
    if (!w) return
    const entry: FavoriteKey = {
      word: w,
      sourceLang: (sourceLang || 'en').toLowerCase(),
      targetLang: (targetLang || 'en').toLowerCase(),
    }
    if (!historyReady.current) addedBeforeLoad.current.push(entry)
    setHistory((prev) => prepend(entry, prev))
  }, [])

  return { history, addToHistory }
}
