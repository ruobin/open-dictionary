import { describe, expect, it, vi } from 'vitest'
import { centsToUsdString, createPayPalClient, usdStringToCents } from './paypalClient'

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('PayPalClient', () => {
  it('formats and parses USD cents cleanly', () => {
    expect(centsToUsdString(100)).toBe('1.00')
    expect(centsToUsdString(101)).toBe('1.01')
    expect(centsToUsdString(500)).toBe('5.00')
    expect(usdStringToCents('5.00')).toBe(500)
    expect(usdStringToCents('1.01')).toBe(101)
  })

  it('caches OAuth tokens, creates orders, captures orders, and verifies webhooks', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/v1/oauth2/token')) {
        return jsonRes({ access_token: 'tok-123', expires_in: 3600 })
      }
      if (url.endsWith('/v2/checkout/orders')) {
        return jsonRes({
          id: 'ORDER-99',
          links: [{ rel: 'payer-action', href: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER-99' }],
        })
      }
      if (url.endsWith('/v2/checkout/orders/ORDER-99/capture')) {
        return jsonRes({
          id: 'ORDER-99',
          payer: { email_address: 'buyer@example.com' },
          purchase_units: [
            {
              custom_id: 'auth0|u1',
              payments: {
                captures: [{ id: 'CAP-99', status: 'COMPLETED', amount: { currency_code: 'USD', value: '5.00' } }],
              },
            },
          ],
        })
      }
      if (url.endsWith('/v1/notifications/verify-webhook-signature')) {
        return jsonRes({ verification_status: 'SUCCESS' })
      }
      return jsonRes({}, 404)
    })

    const client = createPayPalClient({
      env: 'sandbox',
      clientId: 'cid',
      clientSecret: 'csec',
      webhookId: 'wh-1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 1_000_000,
    })

    const created = await client.createOrder({
      amountCents: 500,
      returnUrl: 'https://example.com/support/return',
      cancelUrl: 'https://example.com/support/cancel',
      customId: 'auth0|u1',
      description: 'Buy me a coffee',
    })
    expect(created).toEqual({
      orderId: 'ORDER-99',
      approveUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER-99',
    })

    const captured = await client.captureOrder('ORDER-99')
    expect(captured).toEqual({
      orderId: 'ORDER-99',
      captureId: 'CAP-99',
      amountCents: 500,
      currency: 'USD',
      payerEmail: 'buyer@example.com',
      customId: 'auth0|u1',
    })

    const ok = await client.verifyWebhookSignature({
      headers: {
        authAlgo: 'SHA256withRSA',
        certUrl: 'https://api.sandbox.paypal.com/cert',
        transmissionId: 'id-1',
        transmissionSig: 'sig-1',
        transmissionTime: '2026-12-26T00:00:00Z',
      },
      webhookEvent: { event_type: 'PAYMENT.CAPTURE.COMPLETED' },
    })
    expect(ok).toBe(true)

    // OAuth token was fetched only once across all 3 API calls.
    expect(calls.filter((c) => c.includes('/v1/oauth2/token'))).toHaveLength(1)
  })
})
