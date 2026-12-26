// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetPaymentsStateForTests } from '../hooks/usePaymentsConfig'
import { I18nProvider } from '../i18n/I18nContext'
import SupportReturnPage from '../pages/SupportReturnPage'
import { auth0, json, setupBrowser } from '../testUtils'
import BuyMeCoffeeButton from './BuyMeCoffeeButton'
import SupportModal from './SupportModal'

vi.mock('@auth0/auth0-react', async () => {
  const { auth0 } = await import('../testUtils')
  return { useAuth0: () => auth0 }
})

afterEach(() => {
  resetPaymentsStateForTests()
})

function renderSupport(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <I18nProvider>
        <Routes>
          <Route
            path="/"
            element={
              <>
                <BuyMeCoffeeButton variant="header" />
                <SupportModal />
              </>
            }
          />
          <Route path="/support/return" element={<SupportReturnPage />} />
          <Route path="/support/cancel" element={<SupportReturnPage cancelled />} />
        </Routes>
      </I18nProvider>
    </MemoryRouter>
  )
}

describe('BuyMeCoffeeButton & SupportModal', () => {
  it('stays hidden when PayPal is not configured', async () => {
    setupBrowser((path) => {
      if (path === '/api/payments/config') {
        return json({ enabled: false, provider: null, env: null, currency: 'USD', memberThresholdCents: 100, memberDailyLimit: 100 })
      }
      return json(null)
    })
    renderSupport()
    await waitFor(() => expect(screen.queryByRole('button', { name: /buy me a coffee/i })).toBeNull())
  })

  it('opens the modal, enforces strictly > $1.00 messaging, and creates a PayPal order', async () => {
    let createdBody: unknown = null
    setupBrowser((path, init) => {
      if (path === '/api/payments/config') {
        return json({ enabled: true, provider: 'paypal', env: 'sandbox', currency: 'USD', memberThresholdCents: 100, memberDailyLimit: 100 })
      }
      if (path === '/api/usage/me') {
        return json({ tier: 'user', authState: 'valid', enforcement: 'on', emailVerified: true, today: { used: 2, limit: 20, pool: 'account', resetAt: '2026-12-27T00:00:00.000Z' }, freeTier: 'open' })
      }
      if (path === '/api/payments/paypal/orders') {
        createdBody = JSON.parse(String(init?.body ?? '{}'))
        return json({ orderId: 'ORD-1', approveUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=ORD-1', provider: 'paypal' }, 201)
      }
      return json(null)
    })
    Object.assign(auth0, { isAuthenticated: true, user: { sub: 'auth0|u1' } })

    renderSupport()
    const btn = await screen.findByRole('button', { name: /buy me a coffee/i })
    fireEvent.click(btn)

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText(/Unlocks lifetime Member quota: 100 new words a day/i)).toBeTruthy()

    // Entering exactly $1.00 does NOT unlock membership (strictly > $1.00).
    const input = screen.getByLabelText(/custom amount/i)
    fireEvent.change(input, { target: { value: '1.00' } })
    expect(screen.getByText(/Give more than \$1\.00 total to unlock/i)).toBeTruthy()

    // Selecting $5 preset submits 500 cents.
    fireEvent.click(screen.getByRole('button', { name: '$5' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Pay \$5\.00 with PayPal/i }))
    })
    await waitFor(() => expect(createdBody).toEqual({ amountCents: 500 }))
  })

  it('captures the order on /support/return and shows member confirmation', async () => {
    setupBrowser((path) => {
      if (path === '/api/payments/paypal/orders/ORD-77/capture') {
        return json({
          orderId: 'ORD-77',
          status: 'captured',
          amountCents: 500,
          currency: 'USD',
          linkedToAccount: true,
          isMember: true,
          totalPaidCents: 500,
          memberDailyLimit: 100,
        })
      }
      return json(null)
    })
    Object.assign(auth0, { isAuthenticated: true, user: { sub: 'auth0|u1' } })

    renderSupport('/support/return?token=ORD-77')
    expect(await screen.findByText(/Thank you for the coffee/i)).toBeTruthy()
    expect(screen.getByText(/\$5\.00/)).toBeTruthy()
    expect(screen.getByText(/lifetime Member with 100 new words a day/i)).toBeTruthy()
  })
})
