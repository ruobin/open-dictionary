import { authHeaders, type TokenGetter } from './usage'

export interface PaymentsConfig {
  enabled: boolean
  provider: 'paypal' | 'mock' | null
  env: 'sandbox' | 'live' | 'mock' | null
  currency: 'USD'
  /** Cumulative USD cents must be strictly greater than this (> $1.00). */
  memberThresholdCents: number
  memberDailyLimit: number
}

export interface CreateCheckoutResponse {
  orderId: string
  approveUrl: string
  provider: 'paypal' | 'mock'
}

export interface CaptureCheckoutResponse {
  orderId: string
  status: 'captured'
  amountCents: number
  currency: 'USD'
  linkedToAccount: boolean
  isMember: boolean
  totalPaidCents: number | null
  memberDailyLimit: number
}

export class PaymentApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PaymentApiError'
  }
}

export async function fetchPaymentsConfig(): Promise<PaymentsConfig | null> {
  try {
    const res = await fetch('/api/payments/config', { cache: 'no-store' })
    if (!res.ok) return null
    const body = (await res.json()) as Partial<PaymentsConfig> | null
    if (!body || typeof body.enabled !== 'boolean') return null
    return {
      enabled: body.enabled,
      provider: body.provider ?? null,
      env: body.env ?? null,
      currency: 'USD',
      memberThresholdCents: typeof body.memberThresholdCents === 'number' ? body.memberThresholdCents : 100,
      memberDailyLimit: typeof body.memberDailyLimit === 'number' ? body.memberDailyLimit : 100,
    }
  } catch {
    return null
  }
}

export async function createPayPalOrder(
  amountCents: number,
  getToken?: TokenGetter
): Promise<CreateCheckoutResponse> {
  const res = await fetch('/api/payments/paypal/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders(getToken)) },
    body: JSON.stringify({ amountCents }),
  })
  const body = (await res.json().catch(() => ({}))) as Partial<CreateCheckoutResponse> & {
    error?: string
    message?: string
  }
  if (!res.ok || !body.approveUrl || !body.orderId) {
    throw new PaymentApiError(res.status, body.error ?? `http_${res.status}`, body.message ?? 'Checkout failed')
  }
  return {
    orderId: body.orderId,
    approveUrl: body.approveUrl,
    provider: body.provider ?? 'paypal',
  }
}

export async function capturePayPalOrder(
  orderId: string,
  getToken?: TokenGetter
): Promise<CaptureCheckoutResponse> {
  const res = await fetch(`/api/payments/paypal/orders/${encodeURIComponent(orderId)}/capture`, {
    method: 'POST',
    headers: await authHeaders(getToken),
  })
  const body = (await res.json().catch(() => ({}))) as Partial<CaptureCheckoutResponse> & {
    error?: string
    message?: string
  }
  if (!res.ok || body.status !== 'captured') {
    throw new PaymentApiError(res.status, body.error ?? `http_${res.status}`, body.message ?? 'Capture failed')
  }
  return body as CaptureCheckoutResponse
}

export function formatUsdCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}
