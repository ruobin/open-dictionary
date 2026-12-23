// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import App from './App'
import { I18nProvider } from './i18n/I18nContext'
import { auth0, json, setupBrowser, sleep } from './testUtils'

vi.mock('@auth0/auth0-react', async () => {
  const { auth0 } = await import('./testUtils')
  return { useAuth0: () => auth0 }
})

let navigate: NavigateFunction
let url = ''
function Probe() {
  navigate = useNavigate()
  const location = useLocation()
  url = location.pathname + location.search
  return null
}

function renderApp(path: string): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <I18nProvider>
        <Probe />
        <App />
      </I18nProvider>
    </MemoryRouter>
  )
}

const translate = (entries: Record<string, object>) => (path: string): Response => {
  if (!path.includes('/translate')) return json(null)
  const found = Object.entries(entries).find(([w]) => path.includes(`/${w}?`))
  return found ? json([{ word: found[0], meanings: [], ...found[1] }]) : json({}, 404)
}

it('does not add a word that was not found to history', async () => {
  setupBrowser(translate({ good: {} }))
  renderApp('/word/good')
  await sleep(30)
  expect(screen.getByRole('link', { name: /^good/ })).toBeTruthy()
  act(() => navigate('/word/zzzz'))
  await sleep(30)
  expect(screen.queryByRole('link', { name: /^zzzz/ })).toBeNull()
  expect(screen.getByRole('status').textContent).toContain('zzzz')
})

it('announces when an entry is ready', async () => {
  setupBrowser(translate({ good: {} }))
  renderApp('/word/good')
  expect(screen.getByRole('status').textContent).toBe('Loading…')
  await sleep(30)
  expect(screen.getByRole('status').textContent).toContain('is ready')
})

it('follows a typo suggestion inside the app and keeps the language pair', async () => {
  setupBrowser(translate({ corer: { typo: { suggestion: 'correr' } }, correr: { collocations: ['correr riesgo'] } }))
  renderApp('/word/corer?from=es')
  await sleep(30)
  act(() => screen.getByRole('link', { name: 'correr' }).click())
  await sleep(30)
  expect(url).toBe('/word/correr?from=es')
  expect(screen.getByRole('link', { name: 'correr riesgo' }).getAttribute('href')).toBe('/word/correr%20riesgo?from=es')
})

it('shows a not-found page for an unknown URL', () => {
  setupBrowser(() => json(null))
  renderApp('/nope')
  expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy()
})

it('renders nested admin routes for a signed-in user', async () => {
  setupBrowser((path) => (path.includes('/entries') ? json({ entries: [], hasMore: false }) : json({ status: 'disabled' })))
  Object.assign(auth0, { isAuthenticated: true, user: { sub: 'u1' } })
  renderApp('/admin/entries')
  expect(await screen.findByRole('heading', { name: 'Cache entries' }, { timeout: 5000 })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Audit log' }).getAttribute('href')).toBe('/admin/audit')
})
