/**
 * Minimal PayPal Checkout Orders API v2 client over native `fetch` (no SDK
 * dependency, no frontend JS SDK or CSP relaxation needed).
 */

export interface PayPalClientOptions {
  env: 'sandbox' | 'live'
  clientId: string
  clientSecret: string
  webhookId?: string
  fetchImpl?: typeof fetch
  now?: () => number
}

export interface CreatePayPalOrderInput {
  amountCents: number
  returnUrl: string
  cancelUrl: string
  customId?: string
  description: string
}

export interface CreatePayPalOrderResult {
  orderId: string
  approveUrl: string
}

export interface CapturePayPalOrderResult {
  orderId: string
  captureId: string
  amountCents: number
  currency: string
  payerEmail?: string
  customId?: string
}

export interface VerifyWebhookInput {
  headers: {
    authAlgo: string
    certUrl: string
    transmissionId: string
    transmissionSig: string
    transmissionTime: string
  }
  webhookEvent: unknown
}

export interface PayPalClient {
  readonly env: 'sandbox' | 'live'
  readonly webhookConfigured: boolean
  createOrder(input: CreatePayPalOrderInput): Promise<CreatePayPalOrderResult>
  captureOrder(orderId: string): Promise<CapturePayPalOrderResult>
  verifyWebhookSignature(input: VerifyWebhookInput): Promise<boolean>
}

export class PayPalError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly issue?: string
  ) {
    super(message)
    this.name = 'PayPalError'
  }
}

function baseUrlFor(env: 'sandbox' | 'live'): string {
  return env === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com'
}

export function centsToUsdString(cents: number): string {
  return (cents / 100).toFixed(2)
}

export function usdStringToCents(value: string): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.round(n * 100)
}

interface PayPalOrderResponse {
  id?: string
  status?: string
  links?: Array<{ rel?: string; href?: string }>
  payer?: { email_address?: string }
  purchase_units?: Array<{
    custom_id?: string
    payments?: {
      captures?: Array<{
        id?: string
        status?: string
        custom_id?: string
        amount?: { currency_code?: string; value?: string }
      }>
    }
  }>
  details?: Array<{ issue?: string; description?: string }>
  message?: string
}

function extractCapture(orderId: string, body: PayPalOrderResponse): CapturePayPalOrderResult {
  const unit = body.purchase_units?.[0]
  const capture = unit?.payments?.captures?.find((c) => c.status === 'COMPLETED') ?? unit?.payments?.captures?.[0]
  if (!capture || capture.status !== 'COMPLETED' || !capture.id) {
    throw new PayPalError(`PayPal capture not completed (status: ${capture?.status ?? body.status ?? 'unknown'})`, 409)
  }
  const currency = (capture.amount?.currency_code ?? '').toUpperCase()
  const amountCents = usdStringToCents(capture.amount?.value ?? '')
  if (currency !== 'USD' || amountCents <= 0) {
    throw new PayPalError(`Unexpected PayPal capture amount: ${capture.amount?.value} ${currency}`, 502)
  }
  return {
    orderId: body.id || orderId,
    captureId: capture.id,
    amountCents,
    currency,
    payerEmail: body.payer?.email_address,
    customId: capture.custom_id ?? unit?.custom_id,
  }
}

export function createPayPalClient(opts: PayPalClientOptions): PayPalClient {
  const fetchFn = opts.fetchImpl ?? fetch
  const now = opts.now ?? Date.now
  const baseUrl = baseUrlFor(opts.env)
  let cachedToken: { token: string; expiresAt: number } | null = null

  async function accessToken(): Promise<string> {
    if (cachedToken && cachedToken.expiresAt > now() + 60_000) {
      return cachedToken.token
    }
    const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')
    const res = await fetchFn(`${baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    })
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string
      expires_in?: number
      error_description?: string
    }
    if (!res.ok || !data.access_token) {
      throw new PayPalError(data.error_description ?? 'Failed to obtain PayPal access token', res.status || 502)
    }
    const ttlMs = Math.max(60, Number(data.expires_in ?? 300)) * 1000
    cachedToken = { token: data.access_token, expiresAt: now() + ttlMs }
    return cachedToken.token
  }

  async function paypalJson<T>(path: string, init: RequestInit): Promise<{ status: number; ok: boolean; body: T }> {
    const token = await accessToken()
    const res = await fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    })
    const body = (await res.json().catch(() => ({}))) as T
    return { status: res.status, ok: res.ok, body }
  }

  return {
    env: opts.env,
    webhookConfigured: Boolean(opts.webhookId),

    async createOrder(input) {
      const payload = {
        intent: 'CAPTURE',
        purchase_units: [
          {
            amount: {
              currency_code: 'USD',
              value: centsToUsdString(input.amountCents),
            },
            description: input.description,
            ...(input.customId ? { custom_id: input.customId } : {}),
          },
        ],
        payment_source: {
          paypal: {
            experience_context: {
              brand_name: 'Open Dictionary',
              landing_page: 'LOGIN',
              shipping_preference: 'NO_SHIPPING',
              user_action: 'PAY_NOW',
              return_url: input.returnUrl,
              cancel_url: input.cancelUrl,
            },
          },
        },
      }
      const { status, ok, body } = await paypalJson<PayPalOrderResponse>('/v2/checkout/orders', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      if (!ok || !body.id) {
        const issue = body.details?.[0]?.issue
        throw new PayPalError(body.message ?? 'PayPal createOrder failed', status || 502, issue)
      }
      const approveUrl = body.links?.find((l) => l.rel === 'payer-action' || l.rel === 'approve')?.href
      if (!approveUrl) {
        throw new PayPalError('PayPal createOrder response missing approval URL', 502)
      }
      return { orderId: body.id, approveUrl }
    },

    async captureOrder(orderId) {
      const encoded = encodeURIComponent(orderId)
      const { status, ok, body } = await paypalJson<PayPalOrderResponse>(`/v2/checkout/orders/${encoded}/capture`, {
        method: 'POST',
        body: '{}',
      })
      if (ok) return extractCapture(orderId, body)

      const issue = body.details?.[0]?.issue
      if (issue === 'ORDER_ALREADY_CAPTURED') {
        const existing = await paypalJson<PayPalOrderResponse>(`/v2/checkout/orders/${encoded}`, {
          method: 'GET',
        })
        if (existing.ok) return extractCapture(orderId, existing.body)
      }
      throw new PayPalError(body.message ?? 'PayPal captureOrder failed', status || 502, issue)
    },

    async verifyWebhookSignature(input) {
      if (!opts.webhookId) return false
      const { ok, body } = await paypalJson<{ verification_status?: string }>(
        '/v1/notifications/verify-webhook-signature',
        {
          method: 'POST',
          body: JSON.stringify({
            auth_algo: input.headers.authAlgo,
            cert_url: input.headers.certUrl,
            transmission_id: input.headers.transmissionId,
            transmission_sig: input.headers.transmissionSig,
            transmission_time: input.headers.transmissionTime,
            webhook_id: opts.webhookId,
            webhook_event: input.webhookEvent,
          }),
        }
      )
      return ok && body.verification_status === 'SUCCESS'
    },
  }
}
