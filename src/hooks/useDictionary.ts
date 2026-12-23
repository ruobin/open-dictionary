import { useEffect, useState } from 'react'
import { shouldAnimate } from '../../shared/liveReveal'
import { lookupWordStream, type DictionaryEntry, type LookupError } from '../api/dictionary'
import { useAccessToken } from './useAccessToken'

export type LookupStatus = 'idle' | 'loading' | 'success' | 'error'

export interface DictionaryState {
  status: LookupStatus
  /** Final entries once `status` is 'success'. While 'loading', holds the
   *  best-so-far partial entry when the server is streaming one (else null). */
  data: DictionaryEntry[] | null
  error: LookupError | null
  /** True when the answer was streamed in (or took long enough to feel like it),
   *  so the page should reveal its text progressively. Instant cache hits: false. */
  animate: boolean
}

export function useDictionary(
  word: string,
  sourceLang = 'en',
  targetLang = 'en'
): DictionaryState {
  const key = `${sourceLang}:${targetLang}:${word}`
  // `key` says which lookup the state belongs to; see the return below.
  const [state, setState] = useState<DictionaryState & { key: string }>({
    key,
    status: word ? 'loading' : 'idle',
    data: null,
    error: null,
    animate: false,
  })
  // Signed-in lookups carry the access token so new words are metered per
  // account (docs/design-llm-usage-quotas.md §5.2). The first lookup waits
  // for Auth0 to finish loading, or it would go out anonymous.
  const { getToken, authReady } = useAccessToken()

  useEffect(() => {
    if (!word) {
      setState({ key, status: 'idle', data: null, error: null, animate: false })
      return
    }

    let cancelled = false
    const controller = new AbortController()
    setState({ key, status: 'loading', data: null, error: null, animate: false })
    if (!authReady) return

    const startedAt = Date.now()
    let sawPartial = false

    lookupWordStream(word, sourceLang, targetLang, {
      signal: controller.signal,
      getToken,
      onPartial: (partial) => {
        if (cancelled) return
        sawPartial = true
        setState((prev) =>
          prev.status === 'loading' ? { key, status: 'loading', data: partial, error: null, animate: true } : prev
        )
      },
    })
      .then((data) => {
        if (cancelled) return
        setState({ key, status: 'success', data, error: null, animate: shouldAnimate(sawPartial, Date.now() - startedAt) })
      })
      .catch((error: LookupError) => {
        if (cancelled) return
        setState({ key, status: 'error', data: null, error, animate: false })
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [key, word, sourceLang, targetLang, authReady, getToken])

  // Effects run after the render, so the first render for a new word still holds
  // the previous word's state. Report that as loading, never as this word's answer.
  if (state.key !== key) return { status: word ? 'loading' : 'idle', data: null, error: null, animate: false }
  return state
}
