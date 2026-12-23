// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nContext'
import { json, setupBrowser, sleep } from '../testUtils'
import SearchBar from './SearchBar'

function renderBar(): HTMLInputElement {
  render(
    <MemoryRouter>
      <I18nProvider>
        <SearchBar initialValue="good" initialSourceLang="en" initialTargetLang="en" />
      </I18nProvider>
    </MemoryRouter>
  )
  return screen.getByPlaceholderText('Search a word')
}
const type = (input: HTMLElement, value: string): void => void fireEvent.change(input, { target: { value } })
const isOpen = (): boolean => screen.queryByRole('listbox') !== null

it('does not reopen the list when suggestions arrive after submit', async () => {
  setupBrowser(() => json(['run', 'runner']))
  const input = renderBar()
  type(input, 'run')
  fireEvent.submit(input.closest('form')!)
  await sleep(220)
  expect(isOpen()).toBe(false)
})

it('keeps the list open when a newer query replaces a running one', async () => {
  let n = 0
  setupBrowser((_url, init) => {
    if (++n === 1) return json(['run'])
    return new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
  })
  const input = renderBar()
  type(input, 'r')
  await sleep(200)
  type(input, 'ru')
  await sleep(200) // second request is running
  type(input, 'run') // aborts it
  await sleep(20)
  expect(isOpen()).toBe(true)
})

it('tells assistive technology which suggestion is highlighted', async () => {
  setupBrowser(() => json(['run', 'runner']))
  const input = renderBar()
  expect(input.getAttribute('aria-controls')).toBeNull()
  type(input, 'run')
  await sleep(200)
  expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id)
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  const active = document.getElementById(input.getAttribute('aria-activedescendant')!)
  expect(active?.textContent).toBe('runner')
  expect(active?.getAttribute('aria-selected')).toBe('true')
})
