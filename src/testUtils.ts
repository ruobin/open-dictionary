import { act, cleanup } from '@testing-library/react'
import { vi } from 'vitest'

/** Mutable stand-in for what `useAuth0()` returns. */
export const auth0 = {
  isAuthenticated: false,
  isLoading: false,
  user: undefined as { sub: string } | undefined,
  loginWithRedirect: vi.fn(async () => {}),
  logout: vi.fn(),
  getAccessTokenSilently: async () => 'token',
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export const sleep = (ms: number): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

export const word = (w: string, sourceLang = 'en', targetLang = 'en') => ({ word: w, sourceLang, targetLang })

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>

/** Fresh DOM, storage, signed-out user and fetch mock. Returns "METHOD url" for each request. */
export function setupBrowser(handler: Handler): string[] {
  cleanup()
  const calls: string[] = []
  Object.assign(auth0, { isAuthenticated: false, isLoading: false, user: undefined })
  vi.stubGlobal('localStorage', memoryStorage())
  vi.stubGlobal('sessionStorage', memoryStorage())
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    return handler(url, init)
  })
  return calls
}
