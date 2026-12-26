import { describe, expect, it, vi } from 'vitest'
import { createUsageService } from '../usage'
import { envUsageDefaults } from '../usage/settings'
import { createMemoryUsageStore } from '../usage/store'
import type { PayPalClient } from './paypalClient'
import { createPaymentService, PaymentServiceError } from './service'
import { createMemoryPaymentStore } from './store'

const NOW = new Date('2026-12-26T12:00:00Z')

function setup(opts: { paypal?: PayPalClient | null; mockEnabled?: boolean } = {}) {
  const usageStore = createMemoryUsageStore()
  const usage = createUsageService({
    db: null,
    directory: null,
    store: usageStore,
    meteredProviderId: () => 'llm:test:cheap',
    settings: () => ({ ...envUsageDefaults(), memberDailyLimit: 100 }),
    now: () => NOW,
  })
  const paymentStore = createMemoryPaymentStore()
  const service = createPaymentService({
    db: null,
    usage,
    store: paymentStore,
    paypal: opts.paypal === undefined ? null : opts.paypal,
    mockEnabled: opts.mockEnabled ?? false,
    allowedOrigins: ['https://dict.ai-dictionary.org'],
    now: () => NOW,
  })
  return { service, usageStore, paymentStore }
}

function fakePayPal(overrides: Partial<PayPalClient> = {}): PayPalClient {
  let seq = 1
  return {
    env: 'sandbox',
    webhookConfigured: true,
    createOrder: vi.fn(async ({ amountCents }) => {
      const id = `PP-ORDER-${seq++}`
      return { orderId: id, approveUrl: `https://www.sandbox.paypal.com/checkoutnow?token=${id}&amt=${amountCents}` }
    }),
    captureOrder: vi.fn(async (orderId) => ({
      orderId,
      captureId: `CAP-${orderId}`,
      amountCents: 500,
      currency: 'USD',
      payerEmail: 'supporter@example.com',
    })),
    verifyWebhookSignature: vi.fn(async () => true),
    ...overrides,
  }
}

describe('PaymentService (Buy Me a Coffee / PayPal)', () => {
  it('stays disabled (button hidden) when PayPal is not configured', async () => {
    const { service } = setup({ paypal: null, mockEnabled: false })
    expect(service.config()).toEqual({
      enabled: false,
      provider: null,
      env: null,
      currency: 'USD',
      memberThresholdCents: 100,
      memberDailyLimit: 100,
    })
    await expect(
      service.createCheckout({ sub: 'auth0|u1', amountCents: 500, origin: 'https://dict.ai-dictionary.org' })
    ).rejects.toMatchObject({ code: 'payments_disabled', status: 503 })
  })

  it('validates amount bounds ($1.00 to $500.00)', async () => {
    const { service } = setup({ paypal: fakePayPal() })
    await expect(
      service.createCheckout({ sub: 'auth0|u1', amountCents: 99, origin: 'https://dict.ai-dictionary.org' })
    ).rejects.toMatchObject({ code: 'invalid_amount', status: 400 })
    await expect(
      service.createCheckout({ sub: 'auth0|u1', amountCents: 50_001, origin: 'https://dict.ai-dictionary.org' })
    ).rejects.toMatchObject({ code: 'invalid_amount', status: 400 })
  })

  it('requires strictly more than $1.00 (> 100 cents) and supports cumulative tips', async () => {
    let nextCaptureAmount = 100
    const paypal = fakePayPal({
      captureOrder: vi.fn(async (orderId) => ({
        orderId,
        captureId: `CAP-${orderId}`,
        amountCents: nextCaptureAmount,
        currency: 'USD',
      })),
    })
    const { service, usageStore } = setup({ paypal })

    // First $1.00 tip: recorded, still free (100 is not > 100).
    const order1 = await service.createCheckout({ sub: 'auth0|u1', amountCents: 100, origin: 'https://dict.ai-dictionary.org' })
    const cap1 = await service.captureCheckout(order1.orderId, 'auth0|u1')
    expect(cap1).toMatchObject({ status: 'captured', amountCents: 100, isMember: false, totalPaidCents: 100 })
    expect((await usageStore.getAccount('auth0|u1'))?.plan).toBe('free')

    // Second $1.00 tip: cumulative $2.00 (> $1.00) unlocks Member!
    nextCaptureAmount = 100
    const order2 = await service.createCheckout({ sub: 'auth0|u1', amountCents: 100, origin: 'https://dict.ai-dictionary.org' })
    const cap2 = await service.captureCheckout(order2.orderId, 'auth0|u1')
    expect(cap2).toMatchObject({ status: 'captured', amountCents: 100, isMember: true, totalPaidCents: 200, memberDailyLimit: 100 })
    expect((await usageStore.getAccount('auth0|u1'))?.plan).toBe('member')
  })

  it('credits an account only once across repeated capture calls and webhook delivery', async () => {
    const paypal = fakePayPal()
    const { service, usageStore } = setup({ paypal })

    const order = await service.createCheckout({ sub: 'auth0|u2', amountCents: 500, origin: 'https://dict.ai-dictionary.org' })
    const first = await service.captureCheckout(order.orderId, 'auth0|u2')
    const second = await service.captureCheckout(order.orderId, 'auth0|u2')
    await service.handleWebhook({
      headers: { 'paypal-transmission-id': 'tx-1' },
      rawBody: Buffer.from(
        JSON.stringify({
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          resource: {
            id: `CAP-${order.orderId}`,
            custom_id: 'auth0|u2',
            amount: { currency_code: 'USD', value: '5.00' },
            supplementary_data: { related_ids: { order_id: order.orderId } },
          },
        })
      ),
    })

    expect(first.isMember).toBe(true)
    expect(second.isMember).toBe(true)
    expect((await usageStore.getAccount('auth0|u2'))?.totalPaidCents).toBe(500)
  })

  it('never downgrades an unlimited account when they tip', async () => {
    const paypal = fakePayPal()
    const { service, usageStore } = setup({ paypal })
    await usageStore.ensureAccount('auth0|vip', NOW)
    await usageStore.updateAccount('auth0|vip', { plan: 'unlimited' })

    const order = await service.createCheckout({ sub: 'auth0|vip', amountCents: 500, origin: 'https://dict.ai-dictionary.org' })
    await service.captureCheckout(order.orderId, 'auth0|vip')
    expect((await usageStore.getAccount('auth0|vip'))?.plan).toBe('unlimited')
  })

  it('supports anonymous tips without linking an account', async () => {
    const paypal = fakePayPal()
    const { service, usageStore } = setup({ paypal })

    const order = await service.createCheckout({ sub: null, amountCents: 500, origin: 'https://dict.ai-dictionary.org' })
    const cap = await service.captureCheckout(order.orderId, null)
    expect(cap).toMatchObject({ linkedToAccount: false, isMember: false, totalPaidCents: null })
    expect(usageStore.accounts.size).toBe(0)
  })

  it('handles webhook completion (if user closed tab) and refund clawback', async () => {
    const paypal = fakePayPal()
    const { service, usageStore } = setup({ paypal })

    const order = await service.createCheckout({ sub: 'auth0|u3', amountCents: 500, origin: 'https://dict.ai-dictionary.org' })
    const completed = await service.handleWebhook({
      headers: {},
      rawBody: Buffer.from(
        JSON.stringify({
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          resource: {
            id: 'CAP-W1',
            custom_id: 'auth0|u3',
            amount: { currency_code: 'USD', value: '5.00' },
            supplementary_data: { related_ids: { order_id: order.orderId } },
          },
        })
      ),
    })
    expect(completed).toEqual({ handled: true, eventType: 'PAYMENT.CAPTURE.COMPLETED' })
    expect((await usageStore.getAccount('auth0|u3'))?.plan).toBe('member')

    const refunded = await service.handleWebhook({
      headers: {},
      rawBody: Buffer.from(
        JSON.stringify({
          event_type: 'PAYMENT.CAPTURE.REFUNDED',
          resource: {
            id: 'REFUND-1',
            amount: { currency_code: 'USD', value: '5.00' },
            links: [{ rel: 'up', href: 'https://api-m.sandbox.paypal.com/v2/payments/captures/CAP-W1' }],
          },
        })
      ),
    })
    expect(refunded).toEqual({ handled: true, eventType: 'PAYMENT.CAPTURE.REFUNDED' })
    const after = await usageStore.getAccount('auth0|u3')
    expect(after?.plan).toBe('free')
    expect(after?.totalPaidCents).toBe(0)
  })

  it('rejects webhooks with invalid PayPal signatures', async () => {
    const paypal = fakePayPal({ verifyWebhookSignature: vi.fn(async () => false) })
    const { service } = setup({ paypal })
    await expect(
      service.handleWebhook({ headers: {}, rawBody: Buffer.from('{"event_type":"PAYMENT.CAPTURE.COMPLETED"}') })
    ).rejects.toBeInstanceOf(PaymentServiceError)
  })

  it('supports dev mock checkout when explicitly enabled', async () => {
    const { service, usageStore } = setup({ paypal: null, mockEnabled: true })
    expect(service.config()).toMatchObject({ enabled: true, provider: 'mock', env: 'mock' })
    const order = await service.createCheckout({ sub: 'auth0|dev', amountCents: 200, origin: 'https://dict.ai-dictionary.org' })
    expect(order.approveUrl).toContain('/support/return?token=MOCK-')
    const cap = await service.captureCheckout(order.orderId, 'auth0|dev')
    expect(cap.isMember).toBe(true)
    expect((await usageStore.getAccount('auth0|dev'))?.plan).toBe('member')
  })
})
