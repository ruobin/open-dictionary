// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { auth0, json, setupBrowser, sleep, word } from '../testUtils'
import { notifyUsageChanged } from '../api/usage'
import { useFavorites } from './useFavorites'
import { useTheme } from './useTheme'
import { useUsage } from './useUsage'
import { useUserData } from './useUserData'

vi.mock('@auth0/auth0-react', async () => {
  const { auth0 } = await import('../testUtils')
  return { useAuth0: () => auth0 }
})

const signIn = (): void => void Object.assign(auth0, { isAuthenticated: true, user: { sub: 'u1' } })

describe('useFavorites', () => {
  it('undoes the change when the request fails', async () => {
    setupBrowser((_url, init) => (init?.method === 'POST' ? json({}, 500) : json([])))
    signIn()
    const { result } = renderHook(() => useFavorites())
    await sleep(10)
    act(() => result.current.toggle(word('run')))
    expect(result.current.favorites).toEqual([word('run')])
    await sleep(10)
    expect(result.current.favorites).toEqual([])
  })

  it('puts the favorite back when removing it fails', async () => {
    setupBrowser((_url, init) => (init?.method === 'DELETE' ? json({}, 500) : json([word('run')])))
    signIn()
    const { result } = renderHook(() => useFavorites())
    await sleep(10)
    act(() => result.current.toggle(word('run')))
    expect(result.current.favorites).toEqual([])
    await sleep(10)
    expect(result.current.favorites).toEqual([word('run')])
  })

  it('sends one request per click, also in StrictMode', async () => {
    const calls = setupBrowser(() => json([]))
    signIn()
    const { result } = renderHook(() => useFavorites(), { wrapper: StrictMode })
    await sleep(10)
    act(() => result.current.toggle(word('run')))
    await sleep(10)
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(1)
    expect(result.current.favorites).toEqual([word('run')])
  })
})

describe('useUserData', () => {
  const words = (h: { word: string }[]): string[] => h.map((x) => x.word)

  it('keeps a word looked up before the stored history arrives, and saves the merged list', async () => {
    let saved = ''
    setupBrowser(async (_url, init) => {
      if (init?.method === 'PUT') {
        saved = String(init.body)
        return json({})
      }
      await new Promise((r) => setTimeout(r, 20))
      return json({ history: [word('old')] })
    })
    signIn()
    const { result } = renderHook(() => useUserData())
    act(() => result.current.addToHistory('fresh', 'en', 'en'))
    await sleep(50)
    expect(words(result.current.history)).toEqual(['fresh', 'old'])
    await sleep(550)
    expect(words(JSON.parse(saved).history)).toEqual(['fresh', 'old'])
  })

  it('does not save over a history it could not read', async () => {
    const calls = setupBrowser(() => json({}, 500))
    signIn()
    const { result } = renderHook(() => useUserData())
    await sleep(10)
    act(() => result.current.addToHistory('fresh', 'en', 'en'))
    await sleep(550)
    expect(words(result.current.history)).toEqual(['fresh'])
    expect(calls.filter((c) => c.startsWith('PUT'))).toEqual([])
  })

  it.each(['pagehide', 'unmount'])('saves at once on %s', async (how) => {
    setupBrowser(() => json({}))
    const { result, unmount } = renderHook(() => useUserData())
    await sleep(10)
    act(() => result.current.addToHistory('run', 'en', 'en'))
    expect(localStorage.getItem('userdata:anon')).toBeNull()
    if (how === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    else unmount()
    expect(localStorage.getItem('userdata:anon')).toContain('run')
  })
})

describe('useUsage', () => {
  it('shares one request between components, on mount, sign-in and change', async () => {
    const calls = setupBrowser(async () => {
      await new Promise((r) => setTimeout(r, 5))
      return json({})
    })
    const { rerender } = renderHook(() => [useUsage(), useUsage()])
    await sleep(30)
    expect(calls).toHaveLength(1)
    act(() => notifyUsageChanged())
    await sleep(30)
    expect(calls).toHaveLength(2)
    signIn()
    rerender()
    await sleep(30)
    expect(calls).toHaveLength(3)
  })
})

describe('useTheme', () => {
  it('keeps every toggle in step', () => {
    setupBrowser(() => json({}))
    const wide = renderHook(() => useTheme())
    const narrow = renderHook(() => useTheme())
    act(() => wide.result.current.cycle())
    expect(narrow.result.current.choice).toBe('dark')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    act(() => narrow.result.current.cycle())
    expect(wide.result.current.choice).toBe('light')
  })
})
