import { randomUUID } from 'node:crypto'
import type { Db } from 'mongodb'
import {
  ALLOWED_ORIGINS,
  MEMBER_THRESHOLD_CENTS,
  PAYPAL_CLIENT_ID,
  PAYPAL_CLIENT_SECRET,
  PAYPAL_DEV_MOCK,
  PAYPAL_ENV,
  PAYPAL_WEBHOOK_ID,
  PUBLIC_BASE_URL,
} from '../config'
import type { UsageService } from '../usage'
import { createPayPalClient, PayPalError, usdStringToCents, type PayPalClient } from './paypalClient'
import { createMongoPaymentStore, type PaymentStore } from './store'
import type { PaymentAdminView, PaymentDoc, PaymentsConfigView } from './types'

export const MIN_COFFEE_CENTS = 100 // $1.00 minimum tip; strictly > $1.00 (101+ cents) unlocks membership
export const MAX_COFFEE_CENTS = 50_000 // $500.00 safety ceiling

export class PaymentServiceError extends Error {
  constructor(
    readonly code:
      | 'payments_disabled'
      | 'payments_unavailable'
      | 'invalid_amount'
      | 'invalid_origin'
      | 'order_not_found'
      | 'capture_failed'
      | 'webhook_unauthorized',
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'PaymentServiceError'
  }
}

export interface CreateCheckoutInput {
  sub: string | null
  amountCents: number
  origin: string | undefined
}

export interface CreateCheckoutResult {
  orderId: string
  approveUrl: string
  provider: 'paypal' | 'mock'
}

export interface CaptureCheckoutResult {
  orderId: string
  status: 'captured'
  amountCents: number
  currency: 'USD'
  linkedToAccount: boolean
  isMember: boolean
  totalPaidCents: number | null
  memberDailyLimit: number
}

export interface WebhookInput {
  headers: Record<string, string | string[] | undefined>
  rawBody: Buffer
}

export interface PaymentService {
  config(): PaymentsConfigView
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>
  captureCheckout(orderId: string, callerSub: string | null): Promise<CaptureCheckoutResult>
  handleWebhook(input: WebhookInput): Promise<{ handled: boolean; eventType: string }>
  listRecent(limit?: number): Promise<PaymentAdminView[]>
}

export interface PaymentServiceOptions {
  db: Db | null
  usage: UsageService
  store?: PaymentStore | null
  paypal?: PayPalClient | null
  mockEnabled?: boolean
  allowedOrigins?: string[]
  memberThresholdCents?: number
  now?: () => Date
}

function parseOrigins(): string[] {
  const out = new Set<string>()
  for (const raw of ALLOWED_ORIGINS.split(',')) {
    const trimmed = raw.trim().replace(/\/$/, '')
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) out.add(trimmed)
  }
  const pub = PUBLIC_BASE_URL.trim().replace(/\/$/, '')
  if (pub.startsWith('http://') || pub.startsWith('https://')) out.add(pub)
  return [...out]
}

function resolveSafeOrigin(origin: string | undefined, allowedOrigins: string[]): string | null {
  if (origin) {
    const clean = origin.trim().replace(/\/$/, '')
    if (allowedOrigins.includes(clean)) return clean
  }
  return allowedOrigins[0] ?? null
}

function headerStr(headers: Record<string, string | string[] | undefined>, key: string): string {
  const v = headers[key] ?? headers[key.toLowerCase()]
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '')
}

function toAdminView(doc: PaymentDoc): PaymentAdminView {
  return {
    orderId: doc._id,
    provider: doc.provider,
    env: doc.env,
    captureId: doc.captureId ?? null,
    sub: doc.sub,
    amountCents: doc.amountCents,
    currency: doc.currency,
    status: doc.status,
    payerEmail: doc.payerEmail ?? null,
    createdAt: doc.createdAt.toISOString(),
    capturedAt: doc.capturedAt ? doc.capturedAt.toISOString() : null,
    refundedAt: doc.refundedAt ? doc.refundedAt.toISOString() : null,
  }
}

export function createPaymentService(opts: PaymentServiceOptions): PaymentService {
  const now = opts.now ?? (() => new Date())
  const thresholdCents = opts.memberThresholdCents ?? MEMBER_THRESHOLD_CENTS
  const allowedOrigins = opts.allowedOrigins ?? parseOrigins()
  const store = opts.store !== undefined ? opts.store : opts.db ? createMongoPaymentStore(opts.db) : null

  const paypal: PayPalClient | null =
    opts.paypal !== undefined
      ? opts.paypal
      : PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET
        ? createPayPalClient({
            env: PAYPAL_ENV,
            clientId: PAYPAL_CLIENT_ID,
            clientSecret: PAYPAL_CLIENT_SECRET,
            webhookId: PAYPAL_WEBHOOK_ID,
          })
        : null

  const mockEnabled = opts.mockEnabled ?? (!paypal && PAYPAL_DEV_MOCK)

  function config(): PaymentsConfigView {
    const memberDailyLimit = opts.usage.settings().memberDailyLimit
    if (paypal) {
      return {
        enabled: true,
        provider: 'paypal',
        env: paypal.env,
        currency: 'USD',
        memberThresholdCents: thresholdCents,
        memberDailyLimit,
      }
    }
    if (mockEnabled) {
      return {
        enabled: true,
        provider: 'mock',
        env: 'mock',
        currency: 'USD',
        memberThresholdCents: thresholdCents,
        memberDailyLimit,
      }
    }
    return {
      enabled: false,
      provider: null,
      env: null,
      currency: 'USD',
      memberThresholdCents: thresholdCents,
      memberDailyLimit,
    }
  }

  /**
   * Idempotently marks an order captured and credits the linked account once.
   * Safe under concurrent return-URL capture and PayPal webhook delivery.
   */
  async function fulfillCaptured(
    orderId: string,
    fields: { captureId: string; amountCents: number; payerEmail?: string; customId?: string }
  ): Promise<PaymentDoc | null> {
    if (!store) return null
    const t = now()
    const won = await store.markCapturedIfCreated(orderId, {
      captureId: fields.captureId,
      amountCents: fields.amountCents,
      payerEmail: fields.payerEmail,
      capturedAt: t,
    })
    if (won) {
      if (won.sub && opts.usage.store) {
        await opts.usage.store.recordPaymentCredit(won.sub, won.amountCents, thresholdCents, t)
      }
      return won
    }
    // Already captured (or missing in DB when webhook arrived for an untracked order).
    const existing = await store.getOrder(orderId)
    if (existing) return existing

    // Edge case: webhook arrived for a valid PayPal capture whose `created` row wasn't stored.
    const sub = fields.customId && fields.customId !== 'anon' ? fields.customId : null
    const doc: PaymentDoc = {
      _id: orderId,
      provider: 'paypal',
      env: paypal?.env ?? 'live',
      captureId: fields.captureId,
      sub,
      amountCents: fields.amountCents,
      currency: 'USD',
      status: 'captured',
      ...(fields.payerEmail ? { payerEmail: fields.payerEmail } : {}),
      createdAt: t,
      capturedAt: t,
    }
    try {
      await store.createOrder(doc)
      if (sub && opts.usage.store) {
        await opts.usage.store.recordPaymentCredit(sub, doc.amountCents, thresholdCents, t)
      }
      return doc
    } catch {
      return store.getOrder(orderId)
    }
  }

  async function buildCaptureResult(doc: PaymentDoc, callerSub: string | null): Promise<CaptureCheckoutResult> {
    const memberDailyLimit = opts.usage.settings().memberDailyLimit
    const canRevealAccount = Boolean(doc.sub && callerSub && doc.sub === callerSub)
    let isMember = false
    let totalPaidCents: number | null = null
    if (canRevealAccount && doc.sub && opts.usage.store) {
      const account = await opts.usage.store.getAccount(doc.sub)
      if (account) {
        isMember = account.plan === 'member' || account.plan === 'unlimited'
        totalPaidCents = account.totalPaidCents ?? 0
      }
    }
    return {
      orderId: doc._id,
      status: 'captured',
      amountCents: doc.amountCents,
      currency: 'USD',
      linkedToAccount: Boolean(doc.sub),
      isMember,
      totalPaidCents,
      memberDailyLimit,
    }
  }

  return {
    config,

    async createCheckout(input) {
      const cfg = config()
      if (!cfg.enabled || !cfg.provider || !cfg.env) {
        throw new PaymentServiceError('payments_disabled', 503, 'Payments are not configured yet')
      }
      if (!store) {
        throw new PaymentServiceError('payments_unavailable', 503, 'Payment storage is unavailable')
      }
      if (!Number.isInteger(input.amountCents) || input.amountCents < MIN_COFFEE_CENTS || input.amountCents > MAX_COFFEE_CENTS) {
        throw new PaymentServiceError(
          'invalid_amount',
          400,
          `Amount must be between $${(MIN_COFFEE_CENTS / 100).toFixed(2)} and $${(MAX_COFFEE_CENTS / 100).toFixed(2)}`
        )
      }
      const origin = resolveSafeOrigin(input.origin, allowedOrigins)
      if (!origin) {
        throw new PaymentServiceError('invalid_origin', 400, 'Return origin is not allowed')
      }

      if (cfg.provider === 'mock') {
        const orderId = `MOCK-${randomUUID()}`
        await store.createOrder({
          _id: orderId,
          provider: 'mock',
          env: 'mock',
          sub: input.sub,
          amountCents: input.amountCents,
          currency: 'USD',
          status: 'created',
          createdAt: now(),
        })
        return {
          orderId,
          approveUrl: `${origin}/support/return?token=${encodeURIComponent(orderId)}&mock=1`,
          provider: 'mock',
        }
      }

      const returnUrl = `${origin}/support/return`
      const cancelUrl = `${origin}/support/cancel`
      try {
        const order = await (paypal as PayPalClient).createOrder({
          amountCents: input.amountCents,
          returnUrl,
          cancelUrl,
          customId: input.sub ?? 'anon',
          description: 'Buy me a coffee — Open Dictionary',
        })
        await store.createOrder({
          _id: order.orderId,
          provider: 'paypal',
          env: (paypal as PayPalClient).env,
          sub: input.sub,
          amountCents: input.amountCents,
          currency: 'USD',
          status: 'created',
          createdAt: now(),
        })
        return { orderId: order.orderId, approveUrl: order.approveUrl, provider: 'paypal' }
      } catch (err) {
        if (err instanceof PaymentServiceError) throw err
        console.error('[payments] PayPal createOrder failed:', err)
        throw new PaymentServiceError('capture_failed', 502, 'Could not start PayPal checkout')
      }
    },

    async captureCheckout(orderId, callerSub) {
      const cfg = config()
      if (!cfg.enabled) {
        throw new PaymentServiceError('payments_disabled', 503, 'Payments are not configured yet')
      }
      if (!store) {
        throw new PaymentServiceError('payments_unavailable', 503, 'Payment storage is unavailable')
      }
      const order = await store.getOrder(orderId)
      if (!order) {
        throw new PaymentServiceError('order_not_found', 404, 'Order not found')
      }
      if (order.status === 'captured') {
        return buildCaptureResult(order, callerSub)
      }
      if (order.status !== 'created') {
        throw new PaymentServiceError('capture_failed', 409, `Order cannot be captured (status: ${order.status})`)
      }

      if (order.provider === 'mock') {
        if (!mockEnabled) {
          throw new PaymentServiceError('payments_disabled', 503, 'Mock payments are disabled')
        }
        const captured = await fulfillCaptured(orderId, {
          captureId: `MOCK-CAP-${randomUUID()}`,
          amountCents: order.amountCents,
          payerEmail: 'dev-mock@example.com',
        })
        if (!captured) throw new PaymentServiceError('capture_failed', 500, 'Failed to record mock capture')
        return buildCaptureResult(captured, callerSub)
      }

      if (!paypal) {
        throw new PaymentServiceError('payments_disabled', 503, 'PayPal is not configured')
      }
      try {
        const result = await paypal.captureOrder(orderId)
        const captured = await fulfillCaptured(orderId, {
          captureId: result.captureId,
          amountCents: result.amountCents,
          payerEmail: result.payerEmail,
          customId: result.customId,
        })
        if (!captured) throw new PaymentServiceError('capture_failed', 500, 'Failed to record capture')
        return buildCaptureResult(captured, callerSub)
      } catch (err) {
        if (err instanceof PaymentServiceError) throw err
        if (err instanceof PayPalError) {
          throw new PaymentServiceError('capture_failed', err.status >= 400 && err.status < 500 ? err.status : 502, err.message)
        }
        console.error('[payments] PayPal capture failed:', err)
        throw new PaymentServiceError('capture_failed', 502, 'Could not complete PayPal capture')
      }
    },

    async handleWebhook(input) {
      if (!paypal || !paypal.webhookConfigured) {
        throw new PaymentServiceError('webhook_unauthorized', 503, 'PayPal webhook is not configured')
      }
      let event: Record<string, unknown>
      try {
        event = JSON.parse(input.rawBody.toString('utf8')) as Record<string, unknown>
      } catch {
        throw new PaymentServiceError('webhook_unauthorized', 400, 'Invalid JSON payload')
      }

      const verified = await paypal.verifyWebhookSignature({
        headers: {
          authAlgo: headerStr(input.headers, 'paypal-auth-algo'),
          certUrl: headerStr(input.headers, 'paypal-cert-url'),
          transmissionId: headerStr(input.headers, 'paypal-transmission-id'),
          transmissionSig: headerStr(input.headers, 'paypal-transmission-sig'),
          transmissionTime: headerStr(input.headers, 'paypal-transmission-time'),
        },
        webhookEvent: event,
      })
      if (!verified) {
        throw new PaymentServiceError('webhook_unauthorized', 401, 'Invalid PayPal webhook signature')
      }

      const eventType = typeof event.event_type === 'string' ? event.event_type : 'unknown'
      const resource = (event.resource ?? {}) as {
        id?: string
        custom_id?: string
        amount?: { currency_code?: string; value?: string }
        supplementary_data?: { related_ids?: { order_id?: string } }
        links?: Array<{ rel?: string; href?: string }>
      }

      if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
        const orderId = resource.supplementary_data?.related_ids?.order_id
        const captureId = resource.id
        const currency = (resource.amount?.currency_code ?? '').toUpperCase()
        const amountCents = usdStringToCents(resource.amount?.value ?? '')
        if (orderId && captureId && currency === 'USD' && amountCents > 0) {
          await fulfillCaptured(orderId, {
            captureId,
            amountCents,
            customId: resource.custom_id,
          })
          return { handled: true, eventType }
        }
        return { handled: false, eventType }
      }

      if (eventType === 'PAYMENT.CAPTURE.REFUNDED' || eventType === 'PAYMENT.CAPTURE.REVERSED') {
        if (!store) return { handled: false, eventType }
        // For REFUNDED, the refund resource links back to the capture via the "up" link; for REVERSED, resource.id is the capture.
        let captureId = resource.id
        if (eventType === 'PAYMENT.CAPTURE.REFUNDED') {
          const upHref = resource.links?.find((l) => l.rel === 'up')?.href
          const match = upHref?.match(/\/captures\/([^/?#]+)/)
          if (match?.[1]) captureId = match[1]
        }
        if (!captureId) return { handled: false, eventType }
        const existing = await store.getByCaptureId(captureId)
        if (!existing) return { handled: false, eventType }
        const refundedCents = usdStringToCents(resource.amount?.value ?? '') || existing.amountCents
        const won = await store.markRefundedIfCaptured(captureId, {
          refundedCents,
          refundedAt: now(),
        })
        if (won && won.sub && opts.usage.store) {
          await opts.usage.store.recordPaymentCredit(won.sub, -refundedCents, thresholdCents, now())
        }
        return { handled: Boolean(won), eventType }
      }

      return { handled: false, eventType }
    },

    async listRecent(limit = 50) {
      if (!store) return []
      const docs = await store.listRecent(limit)
      return docs.map(toAdminView)
    },
  }
}
